/*
  ESP32-S3 video relay only (PTZ is done by PC backend on port 8000):
  1) MAC -> find camera IP
  2) RTSP interleaved H264 -> raw TCP backend:8090
  3) First line: CAM <ip>\n
  4) Stall watchdog + RTSP keepalive so stream auto-recovers
*/

#include <WiFi.h>
#include <WiFiClient.h>
#include <Preferences.h>
#include <mbedtls/md5.h>
#include "lwip/etharp.h"
#include "lwip/netif.h"

// ---- EDIT ----
const char* WIFI_SSID = "iotfiy02";
const char* WIFI_PASS = "Growmore1";
const char* CAMERA_MAC = "fc:24:22:2c:00:70";
const char* CAM_USER = "admin";
const char* CAM_PASS = "PYLIYC";
const char* RTSP_PATH = "/Streaming/Channels/101";
const char* BACKEND_HOST = "192.168.137.1";
const uint16_t CAM_PORT = 554;
const uint16_t BACKEND_PORT = 8090;
const size_t PUMP_SIZE = 8192;
const uint32_t RECONNECT_MS = 3000;
const uint32_t STALL_MS = 8000;       // no cam bytes -> full restart
const uint32_t KEEPALIVE_MS = 20000;  // RTSP GET_PARAMETER
const uint32_t WRITE_SLOW_MS = 250;  // only then drain cam toward live

Preferences prefs;
WiFiClient cam;
WiFiClient backend;
IPAddress camIp;
String camHost, sessionId, authHeader, aggregateUri, trackUri;
uint32_t cseq = 1;
uint32_t pumped = 0;
uint32_t lastCamByteMs = 0;
uint32_t lastKeepaliveMs = 0;

bool parseMac(const char* text, uint8_t out[6]) {
  int v[6] = {};
  if (sscanf(text, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6 &&
      sscanf(text, "%x-%x-%x-%x-%x-%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) {
    return false;
  }
  for (int i = 0; i < 6; i++) out[i] = (uint8_t)v[i];
  return true;
}

bool arpMacEquals(IPAddress ip, const uint8_t want[6]) {
  if (!netif_default) return false;
  ip4_addr_t addr;
  IP4_ADDR(&addr, ip[0], ip[1], ip[2], ip[3]);
  ip4_addr_t* ipret = nullptr;
  struct eth_addr* eth = nullptr;
  if (etharp_find_addr(netif_default, &addr, &eth, (const ip4_addr_t**)&ipret) < 0 || !eth) return false;
  return memcmp(eth->addr, want, 6) == 0;
}

bool probe(IPAddress ip) {
  WiFiClient c;
  bool ok = c.connect(ip, CAM_PORT, 100);
  c.stop();
  if (!ok) {
    ok = c.connect(ip, 8000, 80);
    c.stop();
  }
  return ok;
}

void saveIp(IPAddress ip) {
  prefs.putUChar("a", ip[0]);
  prefs.putUChar("b", ip[1]);
  prefs.putUChar("c", ip[2]);
  prefs.putUChar("d", ip[3]);
}

bool loadIp(IPAddress& ip) {
  if (!prefs.isKey("a")) return false;
  ip = IPAddress(prefs.getUChar("a"), prefs.getUChar("b"), prefs.getUChar("c"), prefs.getUChar("d"));
  return ip[0] != 0;
}

bool matchIp(IPAddress ip, const uint8_t want[6], IPAddress& found) {
  Serial.printf("try %s\n", ip.toString().c_str());
  probe(ip);
  delay(8);
  if (!arpMacEquals(ip, want)) return false;
  found = ip;
  Serial.printf("MAC MATCH -> %s\n", ip.toString().c_str());
  return true;
}

bool findCamera(IPAddress& found) {
  uint8_t want[6];
  if (!parseMac(CAMERA_MAC, want)) return false;

  IPAddress local = WiFi.localIP();
  IPAddress last;
  if (loadIp(last) && last != local && matchIp(last, want, found)) {
    saveIp(found);
    return true;
  }

  for (int i = 1; i <= 254; i++) {
    if (i == local[3]) continue;
    IPAddress ip(local[0], local[1], local[2], i);
    if (matchIp(ip, want, found)) {
      saveIp(found);
      return true;
    }
    if (i % 20 == 0) Serial.printf("... .%d\n", i);
    yield();
  }
  return false;
}

String md5Hex(const String& s) {
  unsigned char out[16];
  mbedtls_md5((const unsigned char*)s.c_str(), s.length(), out);
  char hex[33];
  for (int i = 0; i < 16; i++) sprintf(hex + i * 2, "%02x", out[i]);
  hex[32] = 0;
  return String(hex);
}

String headerValue(const String& resp, const char* key) {
  String r = resp, k = key;
  r.toLowerCase();
  k.toLowerCase();
  int start = r.indexOf(k + ":");
  if (start < 0) return "";
  start = resp.indexOf(':', start) + 1;
  while (start < (int)resp.length() && (resp[start] == ' ' || resp[start] == '\t')) start++;
  int end = resp.indexOf("\r\n", start);
  if (end < 0) end = resp.length();
  return resp.substring(start, end);
}

String authParam(const String& www, const char* key) {
  String p = String(key) + "=\"";
  int a = www.indexOf(p);
  if (a < 0) return "";
  a += p.length();
  int b = www.indexOf('"', a);
  return b < 0 ? "" : www.substring(a, b);
}

String digestAuth(const String& method, const String& uri, const String& www) {
  String realm = authParam(www, "realm");
  String nonce = authParam(www, "nonce");
  if (!realm.length() || !nonce.length()) return "";
  String ha1 = md5Hex(String(CAM_USER) + ":" + realm + ":" + CAM_PASS);
  String ha2 = md5Hex(method + ":" + uri);
  String resp = md5Hex(ha1 + ":" + nonce + ":" + ha2);
  return String("Authorization: Digest username=\"") + CAM_USER +
         "\", realm=\"" + realm + "\", nonce=\"" + nonce +
         "\", uri=\"" + uri + "\", response=\"" + resp + "\"";
}

String b64(const String& in) {
  static const char* t = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  String out;
  int val = 0, valb = -6;
  for (size_t i = 0; i < in.length(); i++) {
    val = (val << 8) + (uint8_t)in[i];
    valb += 8;
    while (valb >= 0) {
      out += t[(val >> valb) & 63];
      valb -= 6;
    }
  }
  if (valb > -6) out += t[((val << 8) >> (valb + 8)) & 63];
  while (out.length() % 4) out += '=';
  return out;
}

bool readExact(WiFiClient& c, size_t len, String& out, uint32_t timeoutMs = 5000) {
  out = "";
  out.reserve(len);
  uint32_t t0 = millis();
  while (out.length() < len && millis() - t0 < timeoutMs) {
    while (c.available() && out.length() < len) out += (char)c.read();
    if (out.length() < len) delay(1);
  }
  return out.length() == len;
}

bool readHeaders(WiFiClient& c, String& out, uint32_t timeoutMs = 5000) {
  out = "";
  uint32_t t0 = millis();
  while (millis() - t0 < timeoutMs) {
    while (c.available()) {
      out += (char)c.read();
      if (out.endsWith("\r\n\r\n")) return true;
      if (out.length() > 8192) return false;
    }
    delay(1);
  }
  return false;
}

bool rtsp(const String& method, const String& uri, const String& extra,
          String& headers, String& body, bool retryAuth = true) {
  headers = "";
  body = "";
  String req = method + " " + uri + " RTSP/1.0\r\n";
  req += "CSeq: " + String(cseq++) + "\r\n";
  req += "User-Agent: ESP32S3-Relay/1.3\r\n";
  if (authHeader.length()) req += authHeader + "\r\n";
  if (sessionId.length()) req += "Session: " + sessionId + "\r\n";
  if (extra.length()) req += extra;
  req += "\r\n";

  Serial.printf(">> %s\n", method.c_str());
  cam.print(req);
  if (!readHeaders(cam, headers)) return false;

  int cl = headerValue(headers, "Content-Length").toInt();
  if (cl > 0 && !readExact(cam, (size_t)cl, body)) return false;

  if (headers.startsWith("RTSP/1.0 401") && retryAuth) {
    String www = headerValue(headers, "WWW-Authenticate");
    authHeader = www.indexOf("Digest") >= 0
                     ? digestAuth(method, uri, www)
                     : String("Authorization: Basic ") + b64(String(CAM_USER) + ":" + CAM_PASS);
    return rtsp(method, uri, extra, headers, body, false);
  }
  return headers.indexOf("RTSP/1.0 200") >= 0;
}

// Fire-and-forget keepalive while interleaved media is flowing.
// Reply text mixes into the TCP stream; backend $ scanner skips it.
void sendKeepalive() {
  if (!cam.connected() || !sessionId.length()) return;
  String req = String("GET_PARAMETER ") + aggregateUri + " RTSP/1.0\r\n";
  req += "CSeq: " + String(cseq++) + "\r\n";
  req += "User-Agent: ESP32S3-Relay/1.3\r\n";
  if (authHeader.length()) req += authHeader + "\r\n";
  req += "Session: " + sessionId + "\r\n\r\n";
  cam.print(req);
  lastKeepaliveMs = millis();
  Serial.println(">> GET_PARAMETER (keepalive)");
}

String trackUrl(const String& sdp) {
  int idx = sdp.indexOf("trackID=");
  if (idx < 0) return String("rtsp://") + camHost + ":" + CAM_PORT + RTSP_PATH + "/trackID=1";

  int line = sdp.lastIndexOf("\n", idx);
  if (line < 0) line = 0;
  else line++;
  int vs = sdp.indexOf(':', line) + 1;
  while (vs < (int)sdp.length() && (sdp[vs] == ' ' || sdp[vs] == '\t')) vs++;
  int ve = sdp.indexOf('\r', vs);
  if (ve < 0) ve = sdp.indexOf('\n', vs);
  if (ve < 0) ve = sdp.length();

  String ctrl = sdp.substring(vs, ve);
  ctrl.trim();
  if (ctrl.startsWith("rtsp://")) return ctrl;
  if (ctrl.startsWith("/")) return String("rtsp://") + camHost + ":" + CAM_PORT + ctrl;
  String base = aggregateUri;
  if (!base.endsWith("/")) base += "/";
  return base + ctrl;
}

void hardStop() {
  backend.stop();
  cam.stop();
  sessionId = "";
}

bool connectBackend() {
  if (backend.connected()) return true;
  if (!backend.connect(BACKEND_HOST, BACKEND_PORT, 4000)) return false;
  backend.setNoDelay(true);
  backend.print("CAM ");
  backend.print(camHost);
  backend.print("\n");
  Serial.printf("backend ok, CAM %s\n", camHost.c_str());
  return true;
}

bool startStream() {
  sessionId = "";
  authHeader = "";
  cseq = 1;

  if (!findCamera(camIp)) return false;
  camHost = camIp.toString();
  aggregateUri = String("rtsp://") + camHost + ":" + CAM_PORT + RTSP_PATH;

  hardStop();
  if (!cam.connect(camIp, CAM_PORT, 8000)) return false;
  cam.setNoDelay(true);

  String headers, body;
  if (!rtsp("OPTIONS", aggregateUri, "", headers, body)) return false;
  if (!rtsp("DESCRIBE", aggregateUri, "Accept: application/sdp\r\n", headers, body)) return false;
  trackUri = trackUrl(body);
  if (!rtsp("SETUP", trackUri, "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n", headers, body)) return false;

  sessionId = headerValue(headers, "Session");
  int sc = sessionId.indexOf(';');
  if (sc >= 0) sessionId = sessionId.substring(0, sc);
  sessionId.trim();

  if (!rtsp("PLAY", aggregateUri, "Range: npt=0.000-\r\n", headers, body) &&
      !rtsp("PLAY", trackUri, "Range: npt=0.000-\r\n", headers, body)) {
    return false;
  }

  if (!connectBackend()) {
    hardStop();
    return false;
  }

  pumped = 0;
  lastCamByteMs = millis();
  lastKeepaliveMs = millis();
  Serial.println("PLAY ok — video relay");
  return true;
}

void setup() {
  Serial.begin(115200);
  delay(300);
  prefs.begin("cam", false);

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(300);
    Serial.print(".");
  }
  Serial.println();
  Serial.println(WiFi.localIP());
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    hardStop();
    delay(500);
    return;
  }

  if (!cam.connected()) {
    hardStop();
    if (!startStream()) {
      delay(RECONNECT_MS);
      return;
    }
  }

  // Backend dropped while cam still up — reconnect without tearing RTSP if possible.
  if (!backend.connected()) {
    Serial.println("backend lost — reconnect");
    if (!connectBackend()) {
      // cannot push video; restart whole session soon
      if (millis() - lastCamByteMs > STALL_MS) {
        Serial.println("backend down too long — full restart");
        hardStop();
      }
      delay(500);
      return;
    }
  }

  // Camera stopped sending (half-open TCP / session timeout)
  if (millis() - lastCamByteMs > STALL_MS) {
    Serial.println("cam stall — full restart");
    hardStop();
    delay(300);
    return;
  }

  if (millis() - lastKeepaliveMs >= KEEPALIVE_MS) {
    sendKeepalive();
  }

  static uint8_t buf[PUMP_SIZE];
  static uint32_t dropped = 0;
  int avail = cam.available();
  if (avail <= 0) {
    delay(1);
    return;
  }

  int n = cam.read(buf, avail > (int)PUMP_SIZE ? PUMP_SIZE : avail);
  if (n <= 0) return;
  lastCamByteMs = millis();

  size_t sent = 0;
  uint32_t t0 = millis();
  while (sent < (size_t)n) {
    if (!backend.connected()) {
      Serial.println("backend drop mid-write");
      return;
    }
    size_t w = backend.write(buf + sent, n - sent);
    if (w == 0) {
      delay(2);
      if (millis() - t0 > WRITE_SLOW_MS) {
        // Truly stuck writing — drain some cam bytes toward live, keep pumping.
        int drain = 0;
        while (cam.available() > 0 && drain < 32768) {
          int d = cam.read(buf, cam.available() > (int)PUMP_SIZE ? PUMP_SIZE : cam.available());
          if (d <= 0) break;
          drain += d;
          lastCamByteMs = millis();
        }
        dropped += drain + (n - (int)sent);
        Serial.printf("live-catchup drain=%d drop=%lu\n", drain, (unsigned long)dropped);
        return;
      }
      continue;
    }
    sent += w;
  }

  pumped += sent;
  if (pumped < 60000 || (pumped % 200000) < sent) {
    Serial.printf("pumped %lu\n", (unsigned long)pumped);
  }
}
