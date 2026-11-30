/* ZKEMCrypto.dll proxy. Installed in place of the vendor DLL (original renamed ZKEMCrypto_real.dll).
 * Pass-through, plus: when env ZKPWD is set, the string comm key is authenticated by rewriting the
 * CMD 1106 auth payload with the vendor's own ZKEMSDKUtils_MakeKey(ZKPWD) (SetCommPassword only takes a long).
 * Optional plaintext frame log: env ZKB_WIRE_LOG=<file> (debug only; never logs the key). */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef INT_PTR (*F6)(INT_PTR, INT_PTR, INT_PTR, INT_PTR, INT_PTR, INT_PTR);
typedef INT_PTR (*MK)(const char *, INT_PTR, unsigned char *);

static HMODULE real_dll;
static FILE *lf;

static F6 real(const char *name) {
  if (!real_dll) {
    real_dll = LoadLibraryA("ZKEMCrypto_real.dll");
    const char *path = getenv("ZKB_WIRE_LOG");
    if (path && *path) { lf = fopen(path, "a"); if (lf) setvbuf(lf, NULL, _IONBF, 0); }
  }
  return (F6)GetProcAddress(real_dll, name);
}

static void dump(const char *tag, INT_PTR buf, int len) {
  if (!lf || len <= 0 || len > 8192 || !buf) return;
  fprintf(lf, "%s %d ", tag, len);
  for (int i = 0; i < len; i++) fprintf(lf, "%02x", ((unsigned char *)buf)[i]);
  fprintf(lf, "\n");
}

static unsigned short zk_checksum(const unsigned char *p, int n) {
  unsigned long s = 0;
  for (int i = 0; i + 1 < n; i += 2) s += p[i] | (p[i + 1] << 8);
  if (n & 1) s += p[n - 1];
  while (s >> 16) s = (s & 0xffff) + (s >> 16);
  return (unsigned short)(~s);
}

__declspec(dllexport) INT_PTR ZKEMCrypto_RegisterFilter(INT_PTR a, INT_PTR b, INT_PTR c, INT_PTR d, INT_PTR e, INT_PTR f) {
  return real("ZKEMCrypto_RegisterFilter")(a, b, c, d, e, f);
}
__declspec(dllexport) INT_PTR ZKEMCrypto_UnRegisterFilter(INT_PTR a, INT_PTR b, INT_PTR c, INT_PTR d, INT_PTR e, INT_PTR f) {
  return real("ZKEMCrypto_UnRegisterFilter")(a, b, c, d, e, f);
}
__declspec(dllexport) INT_PTR ZKEMCrypto_GetLastReplyId(INT_PTR a, INT_PTR b, INT_PTR c, INT_PTR d, INT_PTR e, INT_PTR f) {
  return real("ZKEMCrypto_GetLastReplyId")(a, b, c, d, e, f);
}

__declspec(dllexport) INT_PTR ZKEMCrypto_Write(INT_PTR a, INT_PTR b, INT_PTR c, INT_PTR d, INT_PTR e, INT_PTR f) {
  F6 fn = real("ZKEMCrypto_Write");
  static unsigned char tmp[8192];
  const char *pw = getenv("ZKPWD");
  /* frame = 8-byte magic/len header + 8-byte cmd header + 36-byte payload; cmd 0x0452 = 1106 */
  if (pw && *pw && c == 52 && b && ((unsigned char *)b)[8] == 0x52 && ((unsigned char *)b)[9] == 0x04) {
    HMODULE u = LoadLibraryA("zkemsdkutils.dll");
    MK mk = u ? (MK)GetProcAddress(u, "ZKEMSDKUtils_MakeKey") : NULL;
    if (mk) {
      unsigned char key[64] = {0};
      memcpy(tmp, (void *)b, (size_t)c);
      mk(pw, (INT_PTR)strlen(pw), key);
      memcpy(tmp + 16, key, 32);
      tmp[10] = tmp[11] = 0;
      unsigned short ck = zk_checksum(tmp + 8, (int)c - 8);
      tmp[10] = ck & 0xff;
      tmp[11] = ck >> 8;
      b = (INT_PTR)tmp;
    }
  }
  dump("OUT", b, (int)c);
  return fn(a, b, c, d, e, f);
}

__declspec(dllexport) INT_PTR ZKEMCrypto_Read(INT_PTR a, INT_PTR b, INT_PTR c, INT_PTR d, INT_PTR e, INT_PTR f) {
  INT_PTR r = real("ZKEMCrypto_Read")(a, b, c, d, e, f);
  if (r > 0) dump("IN", b, (int)r);
  return r;
}
