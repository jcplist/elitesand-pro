// SPDX-License-Identifier: MPL-2.0
// OBS 外掛端的伴奏直通讀取核心：直接消費共享記憶體頻道（例如 "music"），
// 不經備援麥克風狀態機、不等待 10 秒穩定、不鎖定，斷線或重啟後立即平滑淡入恢復。
// 不依賴 libobs，單元測試可直接以假來源或真實 BridgeWriter 驅動。
#pragma once

#include <cstdint>
#include <vector>

#include "failover_mixer.h"
#include "../transport/bridge_transport.h"

namespace es { namespace bridge {

struct MusicReaderConfig {
  std::uint32_t rate = 48000;       // OBS 的輸出取樣率
  std::uint32_t outChannels = 2;    // 1 或 2
  std::uint32_t blockFrames = 240;  // 每次輸出多少（5 ms）
  double reserveMs = 25.0;          // 共享記憶體內的固定儲備量（吸收排程抖動，延遲固定不漂移）
  double fadeInMs = 5.0;            // 啟動與恢復時的平滑淡入
  double fadeOutMs = 5.0;           // 停止與欠載時的平滑淡出
  double heartbeatTimeoutMs = 500.0;// 引擎心跳逾時
  double slipThresholdMs = 2.0;     // 游標偏離理想位置超過此值才單樣本微調
  double jumpThresholdMs = 50.0;    // 系統休眠或長時間停頓後的直接重對齊門檻
};

enum class MusicReadState { idle, playing };

struct MusicReaderStats {
  MusicReadState state = MusicReadState::idle;
  std::uint32_t readerState = kRsIdle;
  std::uint32_t reason = kRrNone;
  double aheadMs = 0.0;
  double alignMs = 0.0;
  std::uint64_t blocksOutput = 0;
  std::uint64_t playingBlocks = 0;
  std::uint64_t underruns = 0;
  std::uint64_t slips = 0;
  std::uint64_t jumps = 0;
  std::uint64_t lastWriterProgressNs = 0;
};

class MusicStreamReader {
 public:
  explicit MusicStreamReader(const MusicReaderConfig& cfg = MusicReaderConfig{});
  const MusicReaderConfig& config() const noexcept { return cfg_; }
  void setConfig(const MusicReaderConfig& cfg);

  // 下一個區塊是否到期（nowNs ≥ outTs + 區塊長度）。第一次呼叫建立單調時間軸。
  bool due(std::uint64_t nowNs);

  // 產生一個區塊（cfg.blockFrames 個 frame），寫入 out（平面格式，cfg.outChannels 聲道）。
  // 回傳這個區塊的 OBS 時間戳（樣本計數單調遞增）。
  std::uint64_t process(std::uint64_t nowNs, ProcessedFeed& feed, float* const* out);

  const MusicReaderStats& stats() const noexcept { return st_; }
  static const char* stateName(MusicReadState s);

 private:
  std::int64_t msToFrames(double ms) const noexcept;
  std::int64_t nsToFrames(std::int64_t ns) const noexcept;
  bool healthy(const BridgeSnapshot& s, std::uint64_t nowNs, std::uint32_t& reason) const noexcept;
  std::int64_t idealPos(const BridgeSnapshot& s, std::int64_t tC) const noexcept;
  std::uint32_t readSamples(ProcessedFeed& feed, const BridgeSnapshot& s, std::int64_t ideal, float* dst);

  MusicReaderConfig cfg_;
  bool started_ = false;
  std::uint64_t outTs0_ = 0;
  std::uint64_t outFrames_ = 0;
  MusicReadState state_ = MusicReadState::idle;
  std::uint64_t epoch_ = 0;
  std::uint64_t pos_ = 0;
  bool posValid_ = false;
  std::uint64_t lastW_ = 0;
  float gain_ = 0.0f;
  float lastL_ = 0.0f;
  float lastR_ = 0.0f;
  std::vector<float> buf_;
  MusicReaderStats st_;
};

}}  // namespace es::bridge
