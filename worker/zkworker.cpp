// zkworker: JSON-lines bridge to the zkemkeeper.ZKEM COM object (see docs/CONTRACT.md).
// Build: worker/build.sh (mingw-w64, runs under Wine). One process per device.
#include <windows.h>
#include <io.h>
#include <oleauto.h>
#include <cstdio>
#include <iostream>
#include <map>
#include <string>
#include <vector>
#include "json.hpp"

using nlohmann::json;

static std::wstring widen(const std::string& s) {
  if (s.empty()) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
  std::wstring w(n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &w[0], n);
  return w;
}

static std::string narrow(const wchar_t* w, int len) {
  if (!w || len <= 0) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, w, len, nullptr, 0, nullptr, nullptr);
  std::string s(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w, len, &s[0], n, nullptr, nullptr);
  return s;
}

static std::string hex(HRESULT hr) {
  char b[16];
  snprintf(b, sizeof b, "0x%08lX", (unsigned long)hr);
  return b;
}

static json err(const std::string& id, const char* code, const std::string& msg, const std::string& hr = "") {
  json e = {{"code", code}, {"message", msg}};
  if (!hr.empty()) e["hresult"] = hr;
  return {{"id", id}, {"ok", false}, {"error", e}};
}

static void emit(const json& j) {
  std::string s = j.dump(-1, ' ', false, json::error_handler_t::replace);
  fwrite(s.data(), 1, s.size(), stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static IDispatch* g_zk = nullptr;
static std::map<std::wstring, DISPID> g_ids;

// Storage behind a VT_BYREF out-variant; filled by the SDK during Invoke.
struct OutSlot {
  std::string type;
  BSTR b = nullptr;
  LONG i = 0;
  VARIANT_BOOL v = 0;
  double d = 0;
};

static json call(const json& req) {
  const std::string id = req.value("id", "");
  if (!req.contains("method") || !req["method"].is_string()) return err(id, "BAD_REQUEST", "method required");
  const std::wstring name = widen(req["method"].get<std::string>());
  json args = req.value("args", json::array());
  if (!args.is_array()) return err(id, "BAD_REQUEST", "args must be an array");

  DISPID dispid;
  auto it = g_ids.find(name);
  if (it != g_ids.end()) {
    dispid = it->second;
  } else {
    LPOLESTR n = const_cast<LPOLESTR>(name.c_str());
    HRESULT hr = g_zk->GetIDsOfNames(IID_NULL, &n, 1, LOCALE_USER_DEFAULT, &dispid);
    if (FAILED(hr)) return err(id, "UNKNOWN_METHOD", req["method"].get<std::string>(), hex(hr));
    g_ids[name] = dispid;
  }

  const size_t n = args.size();
  std::vector<VARIANT> v(n);        // Invoke wants arguments in reverse order
  std::vector<OutSlot> slots(n);
  for (size_t k = 0; k < n; k++) {
    VARIANT& dst = v[n - 1 - k];
    VariantInit(&dst);
    const json& a = args[k];
    if (a.contains("out")) {
      OutSlot& s = slots[k];
      s.type = a["out"].get<std::string>();
      if (s.type == "bstr") { dst.vt = VT_BYREF | VT_BSTR; dst.pbstrVal = &s.b; }
      else if (s.type == "i32") { dst.vt = VT_BYREF | VT_I4; dst.plVal = &s.i; }
      else if (s.type == "bool") { dst.vt = VT_BYREF | VT_BOOL; dst.pboolVal = &s.v; }
      else if (s.type == "f64") { dst.vt = VT_BYREF | VT_R8; dst.pdblVal = &s.d; }
      else { for (auto& x : v) if (x.vt == VT_BSTR) VariantClear(&x); return err(id, "BAD_REQUEST", "bad out type " + s.type); }
    } else if (a.contains("in")) {
      const json& x = a["in"];
      if (x.is_string()) { dst.vt = VT_BSTR; dst.bstrVal = SysAllocString(widen(x.get<std::string>()).c_str()); }
      else if (x.is_boolean()) { dst.vt = VT_BOOL; dst.boolVal = x.get<bool>() ? VARIANT_TRUE : VARIANT_FALSE; }
      else if (x.is_number_integer()) { dst.vt = VT_I4; dst.lVal = x.get<LONG>(); }
      else if (x.is_number()) { dst.vt = VT_R8; dst.dblVal = x.get<double>(); }
      else { for (auto& y : v) if (y.vt == VT_BSTR) VariantClear(&y); return err(id, "BAD_REQUEST", "unsupported in value"); }
    } else {
      for (auto& y : v) if (y.vt == VT_BSTR) VariantClear(&y);
      return err(id, "BAD_REQUEST", "each arg needs in or out");
    }
  }

  DISPPARAMS dp = {n ? v.data() : nullptr, nullptr, (UINT)n, 0};
  VARIANT ret; VariantInit(&ret);
  EXCEPINFO ex = {};
  UINT argErr = 0;
  HRESULT hr = g_zk->Invoke(dispid, IID_NULL, LOCALE_USER_DEFAULT, DISPATCH_METHOD, &dp, &ret, &ex, &argErr);

  json res;
  if (FAILED(hr)) {
    std::string msg = ex.bstrDescription ? narrow(ex.bstrDescription, SysStringLen(ex.bstrDescription)) : "invoke failed";
    res = err(id, "COM_ERROR", msg, hex(hr));
  } else {
    json r = nullptr;
    VARIANT t; VariantInit(&t);
    if (ret.vt == VT_BOOL) r = ret.boolVal != 0;
    else if (ret.vt == VT_BSTR) r = narrow(ret.bstrVal, SysStringLen(ret.bstrVal));
    else if (ret.vt != VT_EMPTY && ret.vt != VT_NULL && SUCCEEDED(VariantChangeType(&t, &ret, 0, VT_I4))) r = (long)t.lVal;
    VariantClear(&t);
    json out = json::array();
    for (size_t k = 0; k < n; k++) {
      const OutSlot& s = slots[k];
      if (s.type == "bstr") out.push_back(s.b ? narrow(s.b, SysStringLen(s.b)) : std::string());
      else if (s.type == "i32") out.push_back((long)s.i);
      else if (s.type == "bool") out.push_back(s.v != 0);
      else if (s.type == "f64") out.push_back(s.d);
      else out.push_back(nullptr);
    }
    res = {{"id", id}, {"ok", true}, {"ret", r}, {"out", out}};
  }
  for (size_t k = 0; k < n; k++) if (slots[k].b) SysFreeString(slots[k].b);
  for (auto& x : v) if (x.vt == VT_BSTR) VariantClear(&x);
  VariantClear(&ret);
  if (ex.bstrSource) SysFreeString(ex.bstrSource);
  if (ex.bstrDescription) SysFreeString(ex.bstrDescription);
  if (ex.bstrHelpFile) SysFreeString(ex.bstrHelpFile);
  return res;
}

int main() {
  // stdin/stdout stay in text-free binary mode so JSON lines are byte-exact
  _setmode(_fileno(stdout), 0x8000);
  HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  if (FAILED(hr)) { fprintf(stderr, "CoInitializeEx %s\n", hex(hr).c_str()); return 2; }
  CLSID clsid;
  hr = CLSIDFromProgID(L"zkemkeeper.ZKEM", &clsid);
  if (FAILED(hr)) { fprintf(stderr, "ProgID not registered %s\n", hex(hr).c_str()); return 3; }
  hr = CoCreateInstance(clsid, nullptr, CLSCTX_INPROC_SERVER, IID_IDispatch, (void**)&g_zk);
  if (FAILED(hr)) { fprintf(stderr, "CoCreateInstance %s\n", hex(hr).c_str()); return 4; }

  emit({{"event", "ready"}, {"pid", (long)GetCurrentProcessId()}});

  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    json req;
    try { req = json::parse(line); }
    catch (const std::exception& e) { emit(err("", "BAD_REQUEST", std::string("invalid JSON: ") + e.what())); continue; }
    const std::string id = req.value("id", "");
    const std::string op = req.value("op", "");
    try {
      if (op == "ping") emit({{"id", id}, {"ok", true}, {"ret", true}, {"out", json::array()}});
      else if (op == "call") emit(call(req));
      else if (op == "shutdown") { emit({{"id", id}, {"ok", true}, {"ret", true}, {"out", json::array()}}); break; }
      else emit(err(id, "BAD_REQUEST", "unknown op"));
    } catch (const std::exception& e) {
      emit(err(id, "INTERNAL", e.what()));
    }
  }
  g_zk->Release();
  CoUninitialize();
  return 0;
}
