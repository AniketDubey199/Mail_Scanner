/*
 * ArrayBuffer <-> base64 helpers.
 * chrome.runtime messaging does not reliably preserve ArrayBuffers, so all
 * file bytes travel as base64 strings between contexts.
 */
(function () {
  'use strict';

  const CHUNK = 0x8000;

  function bufToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  function base64ToBuf(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  globalThis.MailDocCodec = { bufToBase64, base64ToBuf };
})();
