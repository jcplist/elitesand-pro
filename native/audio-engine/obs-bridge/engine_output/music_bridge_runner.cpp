// SPDX-License-Identifier: MPL-2.0
#include "music_bridge_runner.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstring>

#include "transport/shm_region.h"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <avrt.h>
#include <mmsystem.h>
#endif

namespace es { namespace bridge {

namespace {

int b64Val(unsigned char c) noexcept {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

}  // namespace

MusicBridgeRunner::MusicBridgeRunner(MusicBridgeConfig cfg) : cfg_(std::move(cfg)) {
  if (cfg_.sampleRate < 8000 || cfg_.sampleRate > 192000) cfg_.sampleRate = kInputRate;
  if (cfg_.targetBufferMs < 20.0 || cfg_.targetBufferMs > 200.0) cfg_.targetBufferMs = 60.0;
}

MusicBridgeRunner::~MusicBridgeRunner() { stop(false); }

bool MusicBridgeRunner::decodePcmBase64(const std::string& base64, float* stereoOut) noexcept {
  // 1920 bytes is divisible by 3 (640 groups of 4 base64 chars = 2560 chars, no '=' padding).
  if (!stereoOut || base64.size() != kPacketBase64Chars) return false;
  std::array<std::uint8_t, kPacketBytes> raw{};
  std::size_t outIdx = 0;
  for (std::size_t i = 0; i < kPacketBase64Chars; i += 4) {
    const int a = b64Val(static_cast<unsigned char>(base64[i]));
    const int b = b64Val(static_cast<unsigned char>(base64[i + 1]));
    const int c = b64Val(static_cast<unsigned char>(base64[i + 2]));
    const int d = b64Val(static_cast<unsigned char>(base64[i + 3]));
    if (a < 0 || b < 0 || c < 0 || d < 0) return false;
    const std::uint32_t v = (static_cast<std::uint32_t>(a) << 18) | (static_cast<std::uint32_t>(b) << 12) |
                            (static_cast<std::uint32_t>(c) << 6) | static_cast<std::uint32_t>(d);
    raw[outIdx++] = static_cast<std::uint8_t>((v >> 16) & 0xffu);
    raw[outIdx++] = static_cast<std::uint8_t>((v >> 8) & 0xffu);
    raw[outIdx++] = static_cast<std::uint8_t>(v & 0xffu);
  }
  for (std::size_t i = 0; i < kPacketSamples; ++i) {
    const std::uint16_t lo = raw[2 * i];
    const std::uint16_t hi = raw[2 * i + 1];
    const std::int16_t s = static_cast<std::int16_t>(lo | (hi << 8));
    stereoOut[i] = static_cast<float>(s) / 32768.0f;
  }
  return true;
}

bool MusicBridgeRunner::prepareForRate(std::uint32_t rate, std::string& error) {
  rate = std::max<std::uint32_t>(8000, std::min<std::uint32_t>(192000, rate));
  int err = 0;
  src_.reset(src_new(SRC_SINC_FASTEST, 2, &err));
  if (!src_) {
    error = "src_init_failed";
    return false;
  }
  blockFrames_ = std::max<std::uint32_t>(16, rate / 200);
  outPacketFrames_ = std::max<std::size_t>(16, static_cast<std::size_t>(std::lround(rate / 100.0)));
  targetFrames_ = std::max<std::size_t>(outPacketFrames_ * 2,
                                        static_cast<std::size_t>(std::lround(rate * cfg_.targetBufferMs / 1000.0)));
  targetSamples_ = 2 * targetFrames_;
  // Start draining slightly before the nominal target so the first SRC sinc lookahead doesn't add an extra packet.
  primeSamples_ = targetSamples_ > outPacketFrames_ ? (targetSamples_ - outPacketFrames_) : targetSamples_;
  primeSamples_ &= ~std::size_t(1);
  const std::size_t maxOutFrames = static_cast<std::size_t>(std::ceil(kPacketFrames * (static_cast<double>(rate) / kInputRate) * 1.01)) + 64;
  maxOutSamples_ = 2 * maxOutFrames;
  srcOutBuf_.assign(maxOutSamples_, 0.0f);
  ring_.init(std::max<std::size_t>(targetSamples_ * 4, maxOutSamples_ * 4));

  es::engine::DriftController::Settings settings;
  settings.acquireBandwidthHz = settings.trackBandwidthHz;
  settings.maxCorrection = 0.001;  // ±0.1% max (±1.7 cents), completely inaudible
  drift_.prepare(static_cast<double>(rate), settings);
  primingPackets_ = std::max<int>(2, static_cast<int>(std::lround(cfg_.targetBufferMs / 10.0)));
  correctionPpm_.store(0, std::memory_order_relaxed);
  bufferFrames_.store(0, std::memory_order_relaxed);
  bufferedFlag_.store(false, std::memory_order_relaxed);
  outRate_.store(rate, std::memory_order_release);
  return true;
}

bool MusicBridgeRunner::start(std::string& error) {
  if (running_.load(std::memory_order_acquire)) return true;
  if (!validChannelName(cfg_.channel.c_str())) {
    error = "invalid_channel";
    return false;
  }
  std::uint32_t rate = cfg_.sampleRate;
  if (!prepareForRate(rate, error)) return false;
  if (!writer_.open(cfg_.channel, rate, 2, blockFrames_, error)) return false;
  // If an OBS reader is already attached on this channel with a different sample rate, match it immediately.
  const std::uint32_t want = writer_.wantedRate(monotonicNs());
  if (want >= 8000 && want <= 192000 && want != rate) {
    writer_.close(false);
    if (!prepareForRate(want, error)) return false;
    if (!writer_.open(cfg_.channel, want, 2, blockFrames_, error)) return false;
    rate = want;
  }
  writer_.setLatencyNs(static_cast<std::int64_t>(cfg_.targetBufferMs * 1e6));
  writer_.setStatus(kStRunning | kStDeliverable);
  writer_.heartbeat(monotonicNs());
  running_.store(true, std::memory_order_release);
  lastRateCheckNs_ = monotonicNs();
  startWriterThread();
  return true;
}

void MusicBridgeRunner::startWriterThread() {
  writerRun_.store(true, std::memory_order_release);
  writerThread_ = std::thread([this] { writerMain(); });
}

void MusicBridgeRunner::stopWriterThread() {
  writerRun_.store(false, std::memory_order_release);
  if (writerThread_.joinable()) writerThread_.join();
}

void MusicBridgeRunner::stop(bool clean) {
  running_.store(false, std::memory_order_release);
  stopWriterThread();
  writer_.close(clean);
  src_.reset();
}

bool MusicBridgeRunner::reopenForRate(std::uint32_t newRate) {
  const std::uint32_t prevRate = outRate_.load(std::memory_order_acquire);
  stopWriterThread();
  writer_.close(false);
  std::string err;
  if (!prepareForRate(newRate, err) || !writer_.open(cfg_.channel, newRate, 2, blockFrames_, err)) {
    // Fallback to previous rate so streaming stays alive even if reopen raced.
    prepareForRate(prevRate, err);
    writer_.open(cfg_.channel, prevRate, 2, blockFrames_, err);
    if (writer_.isOpen()) {
      writer_.setLatencyNs(static_cast<std::int64_t>(cfg_.targetBufferMs * 1e6));
      writer_.setStatus(kStRunning | kStDeliverable | kStRateMismatch);
      writer_.heartbeat(monotonicNs());
      startWriterThread();
    }
    return false;
  }
  writer_.setLatencyNs(static_cast<std::int64_t>(cfg_.targetBufferMs * 1e6));
  writer_.setStatus(kStRunning | kStDeliverable);
  writer_.heartbeat(monotonicNs());
  startWriterThread();
  return true;
}

bool MusicBridgeRunner::feedBase64(const std::string& base64) {
  std::array<float, kPacketSamples> stereo{};
  if (!decodePcmBase64(base64, stereo.data())) return false;
  return feedFloatStereo(stereo.data());
}

bool MusicBridgeRunner::feedFloatStereo(const float* stereoFrames) {
  if (!stereoFrames || !src_ || !running_.load(std::memory_order_acquire)) return false;
  if (ring_.freeSpace() < maxOutSamples_) {
    trims_.fetch_add(1, std::memory_order_relaxed);
    return true;
  }
  double correction = 0.0;
  if (primingPackets_ > 0) {
    --primingPackets_;
  } else {
    const double fillFrames = static_cast<double>(ring_.capacity() - ring_.freeSpace()) / 2.0;
    const double targetCenter = static_cast<double>(targetFrames_ > outPacketFrames_ ? (targetFrames_ - outPacketFrames_) : targetFrames_);
    correction = drift_.update(fillFrames, targetCenter, 0.010);
  }
  const double baseRatio = static_cast<double>(outRate_.load(std::memory_order_relaxed)) / static_cast<double>(kInputRate);
  SRC_DATA block{};
  block.data_in = stereoFrames;
  block.input_frames = static_cast<long>(kPacketFrames);
  block.data_out = srcOutBuf_.data();
  block.output_frames = static_cast<long>(maxOutSamples_ / 2);
  block.src_ratio = baseRatio / (1.0 + correction);
  if (src_process(src_.get(), &block) != 0 || block.input_frames_used != static_cast<long>(kPacketFrames) ||
      block.output_frames_gen <= 0 || block.output_frames_gen > block.output_frames) {
    return false;
  }
  const std::size_t n = static_cast<std::size_t>(block.output_frames_gen) * 2;
  correctionPpm_.store(static_cast<int>(std::lround(correction * 1e6)), std::memory_order_relaxed);
  if (ring_.push(srcOutBuf_.data(), n) != n) {
    trims_.fetch_add(1, std::memory_order_relaxed);
    return true;
  }
  packets_.fetch_add(1, std::memory_order_relaxed);
  return true;
}

void MusicBridgeRunner::tick() {
  if (!running_.load(std::memory_order_acquire) || !writer_.isOpen()) return;
  const std::uint64_t now = monotonicNs();
  if (now < lastRateCheckNs_ + 250000000ull) return;
  lastRateCheckNs_ = now;
  const std::uint32_t want = writer_.wantedRate(now);
  const std::uint32_t cur = outRate_.load(std::memory_order_acquire);
  if (want >= 8000 && want <= 192000 && want != cur) {
    reopenForRate(want);
  }
}

void MusicBridgeRunner::writerMain() {
#ifdef _WIN32
  timeBeginPeriod(1);
  DWORD taskIndex = 0;
  HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIndex);
#endif
  const std::uint32_t block = blockFrames_;
  const std::size_t blockSamples = static_cast<std::size_t>(block) * 2;
  const double rate = static_cast<double>(outRate_.load(std::memory_order_acquire));
  const float fadeStep = 1.0f / std::max<float>(1.0f, static_cast<float>(std::lround(rate * 0.003)));
  std::vector<float> buf(blockSamples, 0.0f);
  std::uint64_t t0 = monotonicNs();
  std::uint64_t written = 0;
  bool isBuffered = false;
  float fadeGain = 0.0f;
  float lastL = 0.0f;
  float lastR = 0.0f;

  while (writerRun_.load(std::memory_order_acquire)) {
    const std::uint64_t now = monotonicNs();
    std::uint64_t target = static_cast<std::uint64_t>(static_cast<double>(now - t0) * rate / 1e9);
    if (target > written + static_cast<std::uint64_t>(rate * 0.2)) {
      t0 = now - static_cast<std::uint64_t>(written * 1e9 / rate);
      target = written;
      writer_.addDiscontinuity();
    }
    while (written + block <= target && writerRun_.load(std::memory_order_acquire)) {
      std::size_t avail = ring_.available();
      if (avail > 2 * targetSamples_) {
        const std::size_t excess = (avail - targetSamples_) & ~std::size_t(1);
        if (excess > 0) {
          ring_.skip(excess);
          trims_.fetch_add(1, std::memory_order_relaxed);
          avail = ring_.available();
        }
      }
      if (!isBuffered && avail >= primeSamples_) {
        isBuffered = true;
      }

      if (isBuffered) {
        const std::size_t got = ring_.pop(buf.data(), blockSamples);
        if (got < blockSamples) {
          isBuffered = false;
          underruns_.fetch_add(1, std::memory_order_relaxed);
          const std::size_t gotFrames = got / 2;
          for (std::size_t i = 0; i < gotFrames; ++i) {
            fadeGain = std::max(0.0f, fadeGain - fadeStep);
            buf[2 * i] *= fadeGain;
            buf[2 * i + 1] *= fadeGain;
            lastL = buf[2 * i];
            lastR = buf[2 * i + 1];
          }
          for (std::size_t i = gotFrames; i < block; ++i) {
            if (fadeGain > 0.0f) {
              const float prev = fadeGain;
              fadeGain = std::max(0.0f, fadeGain - fadeStep);
              const float scale = prev > 1e-6f ? (fadeGain / prev) : 0.0f;
              lastL *= scale;
              lastR *= scale;
              buf[2 * i] = lastL;
              buf[2 * i + 1] = lastR;
            } else {
              buf[2 * i] = 0.0f;
              buf[2 * i + 1] = 0.0f;
              lastL = lastR = 0.0f;
            }
          }
        } else {
          bool nonZero = false;
          for (std::size_t i = 0; i < block; ++i) {
            if (fadeGain < 1.0f) {
              fadeGain = std::min(1.0f, fadeGain + fadeStep);
              buf[2 * i] *= fadeGain;
              buf[2 * i + 1] *= fadeGain;
            }
            if (!nonZero && (buf[2 * i] != 0.0f || buf[2 * i + 1] != 0.0f)) nonZero = true;
          }
          lastL = buf[blockSamples - 2];
          lastR = buf[blockSamples - 1];
          if (nonZero) heardBlocks_.fetch_add(1, std::memory_order_relaxed);
        }
      } else {
        for (std::size_t i = 0; i < block; ++i) {
          if (fadeGain > 0.0f) {
            const float prev = fadeGain;
            fadeGain = std::max(0.0f, fadeGain - fadeStep);
            const float scale = prev > 1e-6f ? (fadeGain / prev) : 0.0f;
            lastL *= scale;
            lastR *= scale;
            buf[2 * i] = lastL;
            buf[2 * i + 1] = lastR;
          } else {
            buf[2 * i] = 0.0f;
            buf[2 * i + 1] = 0.0f;
            lastL = lastR = 0.0f;
          }
        }
      }

      const std::uint64_t capNs = t0 + static_cast<std::uint64_t>(written * 1e9 / rate);
      writer_.write(buf.data(), block, capNs);
      written += block;
      blocksWritten_.fetch_add(1, std::memory_order_relaxed);
    }

    writer_.heartbeat(monotonicNs());
    bufferFrames_.store(ring_.available() / 2, std::memory_order_relaxed);
    bufferedFlag_.store(isBuffered, std::memory_order_relaxed);

    const std::uint64_t next = t0 + static_cast<std::uint64_t>((written + block) * 1e9 / rate);
    const std::uint64_t n2 = monotonicNs();
    if (next > n2) std::this_thread::sleep_for(std::chrono::nanoseconds(next - n2));
  }

#ifdef _WIN32
  if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
  timeEndPeriod(1);
#endif
}

double MusicBridgeRunner::bufferMs() const noexcept {
  const std::uint32_t rate = outRate_.load(std::memory_order_relaxed);
  if (!rate) return 0.0;
  return 1000.0 * static_cast<double>(bufferFrames_.load(std::memory_order_relaxed)) / static_cast<double>(rate);
}

bool MusicBridgeRunner::obsConnected() const {
  if (!writer_.isOpen()) return false;
  return !writer_.readers(monotonicNs()).empty();
}

void MusicBridgeRunner::fillStatus(es::engine::Json& out) const {
  const std::uint64_t now = monotonicNs();
  const auto activeReaders = writer_.readers(now);
  const std::uint32_t rate = outRate_.load(std::memory_order_acquire);
  std::uint32_t obsRate = 0;
  es::engine::Json readersArr = es::engine::Json::makeArray();
  static const char* const kStates[] = {"idle", "waiting_stable", "waiting_quiet", "processed", "locked_out", "no_backup"};
  static const char* const kReasons[] = {"none", "engine_gone", "not_deliverable", "underrun", "writer_changed",
                                         "stopping", "lockout", "rate_mismatch", "disarmed"};
  for (const auto& r : activeReaders) {
    if (!obsRate && r.wantRate) obsRate = r.wantRate;
    es::engine::Json o = es::engine::Json::makeObject();
    o.set("pid", r.pid);
    o.set("sourceInstance", std::to_string(r.owner));
    o.set("sampleRate", static_cast<double>(r.wantRate));
    o.set("state", r.state < 6 ? kStates[r.state] : "unknown");
    o.set("lastReason", r.reason < 9 ? kReasons[r.reason] : "unknown");
    o.set("underruns", r.underruns);
    o.set("alignMs", r.alignMs);
    o.set("ageMs", r.ageMs);
    readersArr.push(std::move(o));
  }
  out.set("channel", cfg_.channel);
  out.set("running", running_.load(std::memory_order_acquire));
  out.set("writerOpen", writer_.isOpen());
  out.set("sampleRate", static_cast<double>(rate));
  out.set("obsConnected", !activeReaders.empty());
  out.set("obsRate", static_cast<double>(obsRate));
  out.set("rateMismatch", obsRate != 0 && obsRate != rate);
  out.set("packets", packets_.load(std::memory_order_relaxed));
  out.set("heardBlocks", heardBlocks_.load(std::memory_order_relaxed));
  out.set("underruns", underruns_.load(std::memory_order_relaxed));
  out.set("trims", trims_.load(std::memory_order_relaxed));
  out.set("blocksWritten", blocksWritten_.load(std::memory_order_relaxed));
  out.set("correctionPpm", correctionPpm_.load(std::memory_order_relaxed));
  out.set("bufferMs", bufferMs());
  out.set("buffered", bufferedFlag_.load(std::memory_order_relaxed));
  out.set("framesWritten", writer_.framesWritten());
  out.set("readers", std::move(readersArr));
}

}}  // namespace es::bridge
