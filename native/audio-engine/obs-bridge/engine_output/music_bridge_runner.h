// SPDX-License-Identifier: MPL-2.0
// 獨立伴奏直通橋接執行器：不開啟任何麥克風或 WASAPI 裝置，
// 接收前端 48 kHz 10 ms 立體聲 PCM（base64 或 float），以 libsamplerate + DriftController
// 微調時脈漂移（≤ ±0.1%，人耳不可察覺），並自動跟隨 OBS 取樣率寫入共享記憶體（預設頻道 "music"）。
#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include "drift.h"
#include "json.h"
#include "samplerate.h"
#include "spsc.h"
#include "transport/bridge_transport.h"

namespace es { namespace bridge {

struct MusicBridgeConfig {
  std::string channel = "music";
  std::uint32_t sampleRate = 48000;
  double targetBufferMs = 60.0;
};

class MusicBridgeRunner {
 public:
  static constexpr std::uint32_t kInputRate = 48000;
  static constexpr std::uint32_t kPacketFrames = 480;
  static constexpr std::size_t kPacketSamples = 2 * kPacketFrames;
  static constexpr std::size_t kPacketBytes = kPacketSamples * sizeof(std::int16_t);
  static constexpr std::size_t kPacketBase64Chars = 2560;

  explicit MusicBridgeRunner(MusicBridgeConfig cfg = {});
  ~MusicBridgeRunner();

  // 嚴格解碼 2560 字元的 base64（1920 bytes = 480 個立體聲 s16le frame）為正規化 float [-1, 1]。
  static bool decodePcmBase64(const std::string& base64, float* stereoOut) noexcept;

  bool start(std::string& error);
  void stop(bool clean = true);
  bool isRunning() const noexcept { return running_.load(std::memory_order_acquire); }

  // 僅由控制執行緒呼叫
  bool feedBase64(const std::string& base64);
  bool feedFloatStereo(const float* stereoFrames);
  void tick();
  void fillStatus(es::engine::Json& out) const;

  const std::string& channel() const noexcept { return cfg_.channel; }
  std::uint32_t sampleRate() const noexcept { return outRate_.load(std::memory_order_acquire); }
  std::uint64_t packets() const noexcept { return packets_.load(std::memory_order_relaxed); }
  std::uint64_t heardBlocks() const noexcept { return heardBlocks_.load(std::memory_order_relaxed); }
  std::uint64_t underruns() const noexcept { return underruns_.load(std::memory_order_relaxed); }
  std::uint64_t trims() const noexcept { return trims_.load(std::memory_order_relaxed); }
  int correctionPpm() const noexcept { return correctionPpm_.load(std::memory_order_relaxed); }
  double bufferMs() const noexcept;
  bool buffered() const noexcept { return bufferedFlag_.load(std::memory_order_relaxed); }
  bool obsConnected() const;

 private:
  bool prepareForRate(std::uint32_t rate, std::string& error);
  bool reopenForRate(std::uint32_t newRate);
  void startWriterThread();
  void stopWriterThread();
  void writerMain();

  MusicBridgeConfig cfg_;
  BridgeWriter writer_;
  std::unique_ptr<SRC_STATE, decltype(&src_delete)> src_{nullptr, src_delete};
  es::engine::DriftController drift_;
  es::engine::SpscRing<float> ring_;
  std::vector<float> srcOutBuf_;

  std::atomic<bool> running_{false};
  std::atomic<bool> writerRun_{false};
  std::thread writerThread_;

  std::atomic<std::uint32_t> outRate_{48000};
  std::uint32_t blockFrames_ = 240;
  std::size_t outPacketFrames_ = 480;
  std::size_t targetFrames_ = 2880;
  std::size_t targetSamples_ = 5760;
  std::size_t primeSamples_ = 5280;
  std::size_t maxOutSamples_ = 1088;
  int primingPackets_ = 0;

  std::uint64_t lastRateCheckNs_ = 0;
  std::atomic<std::uint64_t> packets_{0};
  std::atomic<std::uint64_t> heardBlocks_{0};
  std::atomic<std::uint64_t> underruns_{0};
  std::atomic<std::uint64_t> trims_{0};
  std::atomic<std::uint64_t> blocksWritten_{0};
  std::atomic<std::uint64_t> bufferFrames_{0};
  std::atomic<bool> bufferedFlag_{false};
  std::atomic<int> correctionPpm_{0};
};

}}  // namespace es::bridge
