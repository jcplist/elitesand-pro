// SPDX-License-Identifier: MPL-2.0
// Direct OBS music bridge C++ tests:
//  1. Cross-platform base64 PCM decoding (valid & malformed inputs)
//  2. MusicStreamReader: instant start (no 10s wait), 5 ms fade-in/out, zero lockout,
//     rate mismatch, underrun recovery, monotonic timestamps
//  3. MusicBridgeRunner + BridgeReader + MusicStreamReader real shared-memory loopback
//     at 48 kHz -> 48 kHz (exact pitch & stereo separation) and 48 kHz -> 44.1 kHz auto-adaptation
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

#include "core/music_stream_reader.h"
#include "engine_output/music_bridge_runner.h"
#include "transport/bridge_transport.h"
#include "transport/shm_region.h"

using namespace es::bridge;

namespace {

int g_failures = 0;

void expect(bool cond, const char* expr, int line) {
  if (!cond) {
    std::fprintf(stderr, "FAIL line %d: %s\n", line, expr);
    ++g_failures;
  }
}

#define CHECK(x) expect((x), #x, __LINE__)

constexpr double kPi = 3.14159265358979323846;

std::string encodeBase64(const std::uint8_t* data, std::size_t len) {
  static const char kTab[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve((len + 2) / 3 * 4);
  for (std::size_t i = 0; i < len; i += 3) {
    const std::uint32_t a = data[i];
    const std::uint32_t b = (i + 1 < len) ? data[i + 1] : 0;
    const std::uint32_t c = (i + 2 < len) ? data[i + 2] : 0;
    const std::uint32_t v = (a << 16) | (b << 8) | c;
    out.push_back(kTab[(v >> 18) & 63]);
    out.push_back(kTab[(v >> 12) & 63]);
    out.push_back(i + 1 < len ? kTab[(v >> 6) & 63] : '=');
    out.push_back(i + 2 < len ? kTab[v & 63] : '=');
  }
  return out;
}

class MockFeed final : public ProcessedFeed {
 public:
  BridgeSnapshot snap;
  std::vector<float> ring;  // interleaved stereo, indexed by pos % (ring.size()/2)
  std::uint32_t channels = 2;

  MockFeed() { ring.assign(kCapacityFrames * 2, 0.0f); }

  void writeBlock(std::uint32_t frames, const float* interleaved, std::uint64_t captureNs) {
    const std::uint64_t w = snap.writeFrames;
    const std::size_t cap = ring.size() / 2;
    for (std::uint32_t i = 0; i < frames; ++i) {
      const std::size_t idx = static_cast<std::size_t>((w + i) % cap);
      ring[2 * idx] = interleaved[2 * i];
      ring[2 * idx + 1] = interleaved[2 * i + 1];
    }
    snap.anchorFrame = w;
    snap.anchorNs = captureNs;
    snap.writeFrames = w + frames;
  }

  BridgeSnapshot snapshot() override { return snap; }

  std::uint32_t read(std::uint64_t expectEpoch, std::uint64_t pos, std::uint32_t frames, float* dst,
                     std::uint32_t& channelsOut) override {
    channelsOut = 0;
    if (expectEpoch == 0 || expectEpoch != snap.epoch) return 0;
    if (pos >= snap.writeFrames) return 0;
    const std::uint64_t avail = snap.writeFrames - pos;
    const std::uint32_t n = static_cast<std::uint32_t>(std::min<std::uint64_t>(avail, frames));
    const std::size_t cap = ring.size() / 2;
    for (std::uint32_t i = 0; i < n; ++i) {
      const std::size_t idx = static_cast<std::size_t>((pos + i) % cap);
      dst[2 * i] = ring[2 * idx];
      dst[2 * i + 1] = ring[2 * idx + 1];
    }
    channelsOut = channels;
    return n;
  }
};

class RealFeed final : public ProcessedFeed {
 public:
  explicit RealFeed(BridgeReader& r) : r_(r) {}
  BridgeSnapshot snapshot() override { return r_.snapshot(); }
  std::uint32_t read(std::uint64_t e, std::uint64_t p, std::uint32_t f, float* d, std::uint32_t& c) override {
    return r_.read(e, p, f, d, c);
  }

 private:
  BridgeReader& r_;
};

// Estimate dominant frequency via positive-going zero crossings after warmup.
double estimateFrequencyHz(const std::vector<float>& samples, double rate) {
  int crossings = 0;
  std::size_t firstIdx = 0;
  std::size_t lastIdx = 0;
  for (std::size_t i = 1; i < samples.size(); ++i) {
    if (samples[i - 1] <= 0.0f && samples[i] > 0.0f) {
      if (crossings == 0) firstIdx = i;
      lastIdx = i;
      ++crossings;
    }
  }
  if (crossings < 4 || lastIdx <= firstIdx) return 0.0;
  const double periods = static_cast<double>(crossings - 1);
  const double seconds = static_cast<double>(lastIdx - firstIdx) / rate;
  return periods / seconds;
}

void testBase64Decode() {
  std::array<std::int16_t, MusicBridgeRunner::kPacketSamples> pcm{};
  for (std::size_t i = 0; i < MusicBridgeRunner::kPacketFrames; ++i) {
    pcm[2 * i] = static_cast<std::int16_t>(std::lround(16384.0 * std::sin(2.0 * kPi * 440.0 * i / 48000.0)));
    pcm[2 * i + 1] = static_cast<std::int16_t>(i == 0 ? -32768 : (i == 1 ? 32767 : -8192));
  }
  std::array<std::uint8_t, MusicBridgeRunner::kPacketBytes> raw{};
  for (std::size_t i = 0; i < pcm.size(); ++i) {
    const auto u = static_cast<std::uint16_t>(pcm[i]);
    raw[2 * i] = static_cast<std::uint8_t>(u & 0xffu);
    raw[2 * i + 1] = static_cast<std::uint8_t>((u >> 8) & 0xffu);
  }
  const std::string b64 = encodeBase64(raw.data(), raw.size());
  CHECK(b64.size() == MusicBridgeRunner::kPacketBase64Chars);

  std::array<float, MusicBridgeRunner::kPacketSamples> out{};
  CHECK(MusicBridgeRunner::decodePcmBase64(b64, out.data()));
  CHECK(std::fabs(out[1] - (-1.0f)) < 1e-6f);
  CHECK(std::fabs(out[3] - (32767.0f / 32768.0f)) < 1e-6f);
  CHECK(std::fabs(out[5] - (-0.25f)) < 1e-6f);

  // Reject malformed inputs
  CHECK(!MusicBridgeRunner::decodePcmBase64("", out.data()));
  CHECK(!MusicBridgeRunner::decodePcmBase64(b64.substr(0, b64.size() - 1), out.data()));
  CHECK(!MusicBridgeRunner::decodePcmBase64(b64 + "A", out.data()));
  std::string badChar = b64;
  badChar[100] = '!';
  CHECK(!MusicBridgeRunner::decodePcmBase64(badChar, out.data()));
  std::string badPad = b64;
  badPad[badPad.size() - 1] = '=';
  CHECK(!MusicBridgeRunner::decodePcmBase64(badPad, out.data()));
}

void testMusicStreamReaderLifecycle() {
  MusicReaderConfig cfg;
  cfg.rate = 48000;
  cfg.outChannels = 2;
  cfg.blockFrames = 240;  // 5 ms
  cfg.reserveMs = 25.0;
  cfg.fadeInMs = 5.0;
  cfg.fadeOutMs = 5.0;
  MusicStreamReader reader(cfg);

  MockFeed feed;
  feed.snap.attached = true;
  feed.snap.epoch = 42;
  feed.snap.sampleRate = 48000;
  feed.snap.channels = 2;
  feed.snap.status = kStRunning | kStDeliverable;

  std::uint64_t now = 1000000000ull;  // 1.0 s
  const std::uint64_t blockNs = 5000000ull;
  std::vector<float> blockIn(cfg.blockFrames * 2, 0.0f);
  for (std::uint32_t i = 0; i < cfg.blockFrames; ++i) {
    blockIn[2 * i] = 0.5f;
    blockIn[2 * i + 1] = -0.25f;
  }
  std::vector<float> outL(cfg.blockFrames, 0.0f), outR(cfg.blockFrames, 0.0f);
  float* planes[2] = {outL.data(), outR.data()};

  // Prime 35 ms (7 blocks) — reader should start playing right after 25 ms reserve, NOT after 10 seconds!
  std::uint64_t prevTs = 0;
  bool startedPlaying = false;
  bool sawFadeIn = false;
  for (int b = 0; b < 12; ++b) {
    feed.snap.heartbeatNs = now;
    feed.writeBlock(cfg.blockFrames, blockIn.data(), now);
    now += blockNs;
    CHECK(reader.due(now));
    const std::uint64_t ts = reader.process(now, feed, planes);
    if (prevTs != 0) CHECK(ts == prevTs + blockNs);
    prevTs = ts;
    if (!startedPlaying && reader.stats().state == MusicReadState::playing) {
      startedPlaying = true;
      CHECK(b <= 8);  // started within ~40 ms, no 10s wait
      CHECK(outL[0] > 0.0f && outL[0] < 0.05f);  // smooth fade-in
      CHECK(std::fabs(outL[cfg.blockFrames - 1] - 0.5f) < 0.02f);
      CHECK(std::fabs(outR[cfg.blockFrames - 1] - (-0.25f)) < 0.02f);
      sawFadeIn = true;
    }
  }
  CHECK(startedPlaying && sawFadeIn);
  CHECK(reader.stats().state == MusicReadState::playing);
  CHECK(reader.stats().underruns == 0);

  // Stop writer cleanly -> should smoothly fade out without sudden click
  feed.snap.status = kStStopping;
  now += blockNs;
  CHECK(reader.due(now));
  reader.process(now, feed, planes);
  CHECK(reader.stats().state == MusicReadState::idle);
  CHECK(reader.stats().reason == kRrStopping);
  CHECK(outL[0] > 0.4f && outL[0] <= 0.5f);           // starts decaying from 0.5f
  CHECK(std::fabs(outL[cfg.blockFrames - 1]) < 1e-4f);  // fully silent by end of 5 ms fade-out

  // Repeated writer restarts (10 cycles) -> NEVER locks out!
  for (int cycle = 0; cycle < 10; ++cycle) {
    feed.snap.epoch = 100 + static_cast<std::uint64_t>(cycle);
    feed.snap.status = kStRunning | kStDeliverable;
    feed.snap.writeFrames = 0;
    bool resumed = false;
    for (int b = 0; b < 10; ++b) {
      feed.snap.heartbeatNs = now;
      feed.writeBlock(cfg.blockFrames, blockIn.data(), now);
      now += blockNs;
      if (reader.due(now)) {
        reader.process(now, feed, planes);
        if (reader.stats().state == MusicReadState::playing) resumed = true;
      }
    }
    CHECK(resumed);
  }

  // Rate mismatch -> idles with kRrRateMismatch
  feed.snap.sampleRate = 44100;
  feed.snap.heartbeatNs = now;
  now += blockNs;
  reader.process(now, feed, planes);
  CHECK(reader.stats().state == MusicReadState::idle);
  CHECK(reader.stats().reason == kRrRateMismatch);
}

void testRealSharedMemoryLoopback48k() {
  const std::string ch = "tm48-" + std::to_string(currentPid() % 100000);
  MusicBridgeConfig mcfg;
  mcfg.channel = ch;
  mcfg.sampleRate = 48000;
  mcfg.targetBufferMs = 60.0;
  MusicBridgeRunner runner(mcfg);
  std::string err;
  CHECK(runner.start(err));

  BridgeReader br;
  CHECK(br.open(ch, err));
  CHECK(br.claimSlot(monotonicNs()));
  if (ReaderSlot* slot = br.slot()) {
    slot->wantRate.store(48000, std::memory_order_relaxed);
    br.publishHeartbeat(monotonicNs());
  }
  CHECK(runner.obsConnected());

  RealFeed feed(br);
  MusicReaderConfig rcfg;
  rcfg.rate = 48000;
  rcfg.outChannels = 2;
  rcfg.blockFrames = 240;
  MusicStreamReader reader(rcfg);

  std::vector<float> capturedL;
  std::vector<float> capturedR;
  std::vector<float> outL(rcfg.blockFrames, 0.0f), outR(rcfg.blockFrames, 0.0f);
  float* planes[2] = {outL.data(), outR.data()};

  // Stream 450 ms of 440 Hz (L) / 880 Hz (R) in real time (45 packets × 10 ms)
  std::array<float, MusicBridgeRunner::kPacketSamples> pkt{};
  std::uint64_t sampleIndex = 0;
  const auto startWall = std::chrono::steady_clock::now();
  for (int p = 0; p < 45; ++p) {
    for (std::uint32_t i = 0; i < MusicBridgeRunner::kPacketFrames; ++i, ++sampleIndex) {
      pkt[2 * i] = 0.5f * static_cast<float>(std::sin(2.0 * kPi * 440.0 * sampleIndex / 48000.0));
      pkt[2 * i + 1] = 0.5f * static_cast<float>(std::sin(2.0 * kPi * 880.0 * sampleIndex / 48000.0));
    }
    CHECK(runner.feedFloatStereo(pkt.data()));
    runner.tick();

    const auto nextPacketTime = startWall + std::chrono::milliseconds((p + 1) * 10);
    while (std::chrono::steady_clock::now() < nextPacketTime) {
      const std::uint64_t now = monotonicNs();
      if (ReaderSlot* slot = br.slot()) {
        slot->wantRate.store(48000, std::memory_order_relaxed);
        br.publishHeartbeat(now);
      }
      while (reader.due(now)) {
        reader.process(now, feed, planes);
        if (reader.stats().state == MusicReadState::playing && p >= 15) {
          capturedL.insert(capturedL.end(), outL.begin(), outL.end());
          capturedR.insert(capturedR.end(), outR.begin(), outR.end());
        }
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
  }

  CHECK(runner.packets() == 45);
  CHECK(runner.heardBlocks() > 20);
  CHECK(std::abs(runner.correctionPpm()) <= 1000);
  CHECK(capturedL.size() >= 4800);  // at least 100 ms captured after warmup

  const double freqL = estimateFrequencyHz(capturedL, 48000.0);
  const double freqR = estimateFrequencyHz(capturedR, 48000.0);
  std::printf("48k loopback measured: L=%.2f Hz (expect 440), R=%.2f Hz (expect 880), corr=%d ppm, underruns=%llu\n",
              freqL, freqR, runner.correctionPpm(), static_cast<unsigned long long>(runner.underruns()));
  CHECK(std::fabs(freqL - 440.0) < 3.0);
  CHECK(std::fabs(freqR - 880.0) < 6.0);

  es::engine::Json st = es::engine::Json::makeObject();
  runner.fillStatus(st);
  CHECK(st.get("obsConnected") && st.get("obsConnected")->asBool());
  CHECK(st.get("sampleRate") && st.get("sampleRate")->asNumber() == 48000.0);

  br.close();
  runner.stop(true);
}

void testRateAdaptation48kTo44100() {
  const std::string ch = "tm44-" + std::to_string(currentPid() % 100000);
  MusicBridgeConfig mcfg;
  mcfg.channel = ch;
  mcfg.sampleRate = 48000;
  mcfg.targetBufferMs = 60.0;
  MusicBridgeRunner runner(mcfg);
  std::string err;
  CHECK(runner.start(err));
  CHECK(runner.sampleRate() == 48000);

  BridgeReader br;
  CHECK(br.open(ch, err));
  CHECK(br.claimSlot(monotonicNs()));
  // Simulate OBS configured at 44.1 kHz
  if (ReaderSlot* slot = br.slot()) {
    slot->wantRate.store(44100, std::memory_order_relaxed);
    br.publishHeartbeat(monotonicNs());
  }

  // Wait >250 ms rate-check interval so runner.tick() automatically adapts to 44100 Hz
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(600);
  while (runner.sampleRate() != 44100 && std::chrono::steady_clock::now() < deadline) {
    if (ReaderSlot* slot = br.slot()) {
      slot->wantRate.store(44100, std::memory_order_relaxed);
      br.publishHeartbeat(monotonicNs());
    }
    runner.tick();
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
  CHECK(runner.sampleRate() == 44100);

  RealFeed feed(br);
  MusicReaderConfig rcfg;
  rcfg.rate = 44100;
  rcfg.outChannels = 2;
  rcfg.blockFrames = 220;
  MusicStreamReader reader(rcfg);

  std::vector<float> capturedL;
  std::vector<float> outL(rcfg.blockFrames, 0.0f), outR(rcfg.blockFrames, 0.0f);
  float* planes[2] = {outL.data(), outR.data()};

  // Feed 440 Hz at 48 kHz -> must arrive at OBS 44.1 kHz with EXACTLY 440 Hz pitch (zero pitch drop!)
  std::array<float, MusicBridgeRunner::kPacketSamples> pkt{};
  std::uint64_t sampleIndex = 0;
  const auto startWall = std::chrono::steady_clock::now();
  for (int p = 0; p < 40; ++p) {
    for (std::uint32_t i = 0; i < MusicBridgeRunner::kPacketFrames; ++i, ++sampleIndex) {
      const float s = 0.5f * static_cast<float>(std::sin(2.0 * kPi * 440.0 * sampleIndex / 48000.0));
      pkt[2 * i] = s;
      pkt[2 * i + 1] = s;
    }
    CHECK(runner.feedFloatStereo(pkt.data()));
    const auto nextPacketTime = startWall + std::chrono::milliseconds((p + 1) * 10);
    while (std::chrono::steady_clock::now() < nextPacketTime) {
      const std::uint64_t now = monotonicNs();
      if (ReaderSlot* slot = br.slot()) {
        slot->wantRate.store(44100, std::memory_order_relaxed);
        br.publishHeartbeat(now);
      }
      while (reader.due(now)) {
        reader.process(now, feed, planes);
        if (reader.stats().state == MusicReadState::playing && p >= 15) {
          capturedL.insert(capturedL.end(), outL.begin(), outL.end());
        }
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
  }

  CHECK(capturedL.size() >= 4410);
  const double freqL = estimateFrequencyHz(capturedL, 44100.0);
  std::printf("48k->44.1k adapted measured: L=%.2f Hz (expect 440)\n", freqL);
  CHECK(std::fabs(freqL - 440.0) < 3.0);

  br.close();
  runner.stop(true);
}

}  // namespace

int main() {
  testBase64Decode();
  testMusicStreamReaderLifecycle();
  testRealSharedMemoryLoopback48k();
  testRateAdaptation48kTo44100();
  if (g_failures == 0) {
    std::printf("ALL music bridge tests passed.\n");
    return 0;
  }
  std::fprintf(stderr, "%d test failure(s).\n", g_failures);
  return 1;
}
