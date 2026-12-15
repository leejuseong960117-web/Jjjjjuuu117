/* 백업 암호화 상자 — 브라우저 내장 Web Crypto API 만 사용한다 (서버·외부 서비스 없음, 월 0원)
   키 유도: PBKDF2-SHA256 (250,000회)  ·  암호화: AES-GCM-256 (128bit 인증 태그)
   비밀번호는 저장하지 않고, 복원할 때 입력한 비밀번호로만 열 수 있다.

   v1.3.1 보안 보완
   · 이전(v1.3)의 pwdCheck 는 비밀번호의 SHA-256 앞부분이라, 파일만 있으면 PBKDF2를 거치지 않고
     한 번의 해시로 암호를 확인할 수 있는 '빠른 검증 오라클'이었다. 지금은 PBKDF2 로 유도한
     키 재료(256bit)에서 HKDF-SHA256 으로 파생한 값만 pwdCheck 로 쓴다. 따라서 pwdCheck 를
     이용한 추측도 매번 PBKDF2 250,000회를 거쳐야 해서, 본 암호화와 같은 비용이 든다.
   · salt(16B)·IV(12B)는 백업할 때마다 새 난수로 만든다.
   · 옛 v1.3 파일(pwdCheck: '해시-해시')은 그 검증값을 쓰지 않고 AES-GCM 복호화 시도로만 판정한다
     (빠른 오라클을 남기지 않기 위해). */
(function () {
  'use strict';

  const KDF_ITER = 250000;
  const KDF_MIN_ITER = 10000;          // 하위 호환(다른 반복 수로 만든 파일)
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const FORMAT = 'CardExpense-Encrypted';
  const FORMAT_VER = 2;                // v2: PBKDF2 기반 pwdCheck
  const CHECK_TAG = 'v2:';
  const CHECK_INFO = 'CardExpense pwdCheck v2';
  const CHECK_BYTES = 16;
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

  /** PBKDF2-SHA256 키 재료(256bit). 암호화 키와 pwdCheck 모두 이 한 번의 유도에서 나온다. */
  async function deriveBits(password, salt, iterations) {
    const base = await window.crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
    return window.crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
      base, 256);
  }
  async function aesKeyFromBits(bits) {
    return window.crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  /**
   * 비밀번호 확인값 — PBKDF2 결과에서 HKDF-SHA256(도메인 분리)으로 파생한 16바이트.
   * 확인값을 계산하려면 본 암호화와 똑같이 PBKDF2 250,000회를 거쳐야 한다(빠른 오라클 없음).
   */
  async function checkFromBits(bits, salt) {
    const hk = await window.crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
    const out = await window.crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: salt, info: enc.encode(CHECK_INFO) },
      hk, CHECK_BYTES * 8);
    return CHECK_TAG + toHex(out);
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
    const salt = randomBytes(SALT_BYTES);      // 백업마다 새 난수
    const iv = randomBytes(IV_BYTES);          // 백업마다 새 난수
    const bits = await deriveBits(password, salt, KDF_ITER);
    const key = await aesKeyFromBits(bits);
    const cipher = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, key, enc.encode(String(plainText)));
    const envelope = {
      app: 'CardExpense',
      format: FORMAT,
      formatVersion: FORMAT_VER,
      cipher: 'AES-GCM-256',
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITER, salt: toB64(salt) },
      pwdCheckAlg: 'PBKDF2-SHA256@' + KDF_ITER + '+HKDF-SHA256/128',
      iv: toB64(iv),
      integrity: 'sha256:' + (await sha256Hex(String(plainText))),
      pwdCheck: await checkFromBits(bits, salt),
      createdAt: new Date().toISOString(),
      ciphertext: toB64(new Uint8Array(cipher))
    };
    return JSON.stringify(envelope, null, 1);
  }

  /** 봉투(객체)인지 */
  function isEnvelope(obj) {
    return !!(obj && obj.app === 'CardExpense' && (obj.format === FORMAT || obj.ciphertext));
  }

  /** v2 확인값인지(v1.3 이전 파일의 '해시-해시' 값은 쓰지 않는다) */
  function isStrongCheck(v) {
    return typeof v === 'string' && v.indexOf(CHECK_TAG) === 0 && v.length === CHECK_TAG.length + CHECK_BYTES * 2;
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

    const strong = isStrongCheck(env.pwdCheck);
    // 암호 '확인'도 PBKDF2 키 유도를 거친 값으로만 한다(빠른 검증 수단 없음)
    const bits = await deriveBits(String(password), salt, iterations);
    if (strong) {
      const want = await checkFromBits(bits, salt);
      if (want !== env.pwdCheck) throw err('BAD_PASSWORD', '암호가 맞지 않습니다.');
    }

    let plainBuf;
    try {
      const key = await aesKeyFromBits(bits);
      plainBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, key, cipherText);
    } catch (e) {
      if (strong) throw err('CORRUPT', '백업 파일이 손상되어 열 수 없습니다.');
      throw err('BAD_PASSWORD', '암호가 맞지 않거나 파일이 손상되었습니다.');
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
    KDF_ITER, FORMAT, FORMAT_VER, available, encryptText, decryptEnvelope, isEnvelope, isStrongCheck,
    deriveBits, sha256Hex, toB64, fromB64, toHex, randomBytes, strength
  };
})();
