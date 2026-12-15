/* 백업 암호화 상자 — 브라우저 내장 Web Crypto API 만 사용한다 (서버·외부 서비스 없음, 월 0원)
   키 유도: PBKDF2-SHA256 (250,000회)  ·  암호화: AES-GCM-256 (인증 태그 포함)
   비밀번호는 저장하지 않고, 복원할 때 입력한 비밀번호로만 열 수 있다. */
(function () {
  'use strict';

  const KDF_ITER = 250000;
  const KDF_MIN_ITER = 10000;          // 하위 호환(다른 반복 수로 만든 파일)
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const FORMAT = 'CardExpense-Encrypted';
  const FORMAT_VER = 1;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function err(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  function available() {
    return !!(window.crypto && window.crypto.subtle && window.crypto.subtle.importKey);
  }

  function toB64(bytes) {
    const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let s = '';
    for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function fromB64(text) {
    const s = String(text == null ? '' : text).replace(/\s+/g, '');
    if (!s) throw err('CORRUPT', '암호화된 내용이 비어 있습니다.');
    let bin;
    try { bin = atob(s); } catch (e) { throw err('CORRUPT', '암호화된 내용이 손상되었습니다.'); }
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function toHex(bytes) {
    return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
      .map(b => b.toString(16).padStart(2, '0')).join('');
  }
  function randomBytes(n) {
    const b = new Uint8Array(n);
    window.crypto.getRandomValues(b);
    return b;
  }

  async function sha256Hex(input) {
    const bytes = typeof input === 'string' ? enc.encode(input) : input;
    if (!available()) throw err('NO_CRYPTO', '이 브라우저에서는 암호화 기능을 쓸 수 없습니다.');
    const dig = await window.crypto.subtle.digest('SHA-256', bytes);
    return toHex(dig);
  }

  async function deriveKey(password, salt, iterations) {
    const base = await window.crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return window.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  /** 비밀번호 확인값 — 암호가 틀린 경우와 파일이 깨진 경우를 구분하기 위해서만 쓴다(비밀번호 자체는 저장하지 않음) */
  async function passwordCheck(salt, password) {
    const s = new Uint8Array(salt.length + 4);
    s.set(salt, 0);
    s.set(enc.encode('|ce|'), salt.length);
    return (await sha256Hex(s)) + '-' + (await sha256Hex(enc.encode(String(password)))).slice(0, 16);
  }

  /**
   * 평문 문자열을 비밀번호로 암호화해 봉투(JSON) 문자열을 만든다.
   * @returns {Promise<string>} 암호화 백업 파일 내용
   */
  async function encryptText(plainText, password) {
    if (!available()) throw err('NO_CRYPTO', '이 브라우저에서는 암호화 기능을 쓸 수 없습니다.');
    if (!password || String(password).length < 8) {
      throw err('WEAK_PASSWORD', '비밀번호는 8자 이상으로 정해 주세요.');
    }
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const key = await deriveKey(String(password), salt, KDF_ITER);
    const cipher = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, key, enc.encode(String(plainText)));
    const envelope = {
      app: 'CardExpense',
      format: FORMAT,
      formatVersion: FORMAT_VER,
      cipher: 'AES-GCM-256',
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITER, salt: toB64(salt) },
      iv: toB64(iv),
      integrity: 'sha256:' + (await sha256Hex(String(plainText))),
      pwdCheck: await passwordCheck(salt, password),
      createdAt: new Date().toISOString(),
      ciphertext: toB64(new Uint8Array(cipher))
    };
    return JSON.stringify(envelope, null, 1);
  }

  /** 봉투(객체)인지 */
  function isEnvelope(obj) {
    return !!(obj && obj.app === 'CardExpense' && (obj.format === FORMAT || obj.ciphertext));
  }

  /**
   * 암호화 봉투를 열어 평문 문자열을 돌려준다.
   * 실패 사유: NEED_PASSWORD / BAD_PASSWORD / CORRUPT / NO_CRYPTO
   */
  async function decryptEnvelope(env, password) {
    if (!available()) throw err('NO_CRYPTO', '이 브라우저에서는 암호화 기능을 쓸 수 없습니다.');
    if (!password) throw err('NEED_PASSWORD', '이 백업은 암호가 필요합니다.');
    if (!env || !env.ciphertext) throw err('CORRUPT', '암호화 백업 파일의 내용이 없습니다.');
    const kdf = env.kdf || {};
    const iterations = Number(kdf.iterations) || KDF_ITER;
    if (iterations < KDF_MIN_ITER) throw err('CORRUPT', '암호화 방식 정보가 손상되었습니다.');
    let salt, iv, cipherText;
    try {
      salt = fromB64(kdf.salt);
      iv = fromB64(env.iv);
      cipherText = fromB64(env.ciphertext);
    } catch (e) {
      throw err('CORRUPT', '암호화 백업 파일이 손상되었습니다.');
    }
    if (!salt.length || !iv.length) throw err('CORRUPT', '암호화 방식 정보가 손상되었습니다.');

    if (env.pwdCheck) {
      let check;
      try { check = await passwordCheck(salt, password); } catch (e) { check = null; }
      if (check && check !== env.pwdCheck) throw err('BAD_PASSWORD', '암호가 맞지 않습니다.');
    }

    let plainBuf;
    try {
      const key = await deriveKey(String(password), salt, iterations);
      plainBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, key, cipherText);
    } catch (e) {
      throw err(env.pwdCheck ? 'CORRUPT' : 'BAD_PASSWORD',
        env.pwdCheck ? '백업 파일이 손상되어 열 수 없습니다.' : '암호가 맞지 않거나 파일이 손상되었습니다.');
    }
    let text;
    try { text = dec.decode(plainBuf); } catch (e) { throw err('CORRUPT', '백업 내용을 읽을 수 없습니다.'); }
    if (env.integrity && env.integrity.indexOf('sha256:') === 0) {
      const got = 'sha256:' + (await sha256Hex(text));
      if (got !== env.integrity) throw err('CORRUPT', '백업 내용이 손상되었습니다(무결성 확인 실패).');
    }
    return text;
  }

  /** 아주 간단한 비밀번호 세기 안내 (강제하지 않음) */
  function strength(password) {
    const s = String(password || '');
    let score = 0;
    if (s.length >= 8) score++;
    if (s.length >= 12) score++;
    if (/[a-zA-Z]/.test(s) && /\d/.test(s)) score++;
    if (/[^a-zA-Z0-9]/.test(s)) score++;
    return Math.min(4, score);
  }

  window.CEBox = {
    KDF_ITER, FORMAT, available, encryptText, decryptEnvelope, isEnvelope,
    sha256Hex, toB64, fromB64, toHex, randomBytes, strength, passwordCheck
  };
})();
