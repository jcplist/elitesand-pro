// SPDX-License-Identifier: MPL-2.0
#include "music_stream_reader.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>

namespace es { namespace bridge {

namespace {
constexpr double kNsPerSec = 1e9;
}  // namespace

const char* MusicStreamReader::stateName(MusicReadState s) {
  switch (s) {
    case MusicReadState::idle: return "idle";
    case MusicReadState::playing: return "playing";
  }
  return "unknown";
}

MusicStreamReader::MusicStreamReader(const MusicReaderConfig& cfg) { setConfig(cfg); }

void MusicStreamReader::setConfig(const MusicReaderConfig& cfg) {
  cfg_ = cfg;
  cfg_.rate = std::max<std::uint32_t>(8000, std::min<std::uint32_t>(192000, cfg_.rate));
  cfg_.outChannels = std::max<std::uint32_t>(1, std::min<std::uint32_t>(2, cfg_.outChannels));
  cfg_.blockFrames = std::max<std::uint32_t>(16, cfg_.blockFrames);
  buf_.assign(static_cast<std::size_t>(cfg_.blockFrames + 2) * 2, 0.0f);
  started_ = false;
  posValid_ = false;
  state_ = MusicReadState::idle;
  gain_ = 0.0f;
  lastL_ = 0.0f;
  lastR_ = 0.0f;
}

std::int64_t MusicStreamReader::msToFrames(double ms) const noexcept {
  return static_cast<std::int64_t>(ms * cfg_.rate / 1000.0 + 0.5);
}

std::int64_t MusicStreamReader::nsToFrames(std::int64_t ns) const noexcept {
  return static_cast<std::int64_t>(std::floor(static_cast<double>(ns) * cfg_.rate / kNsPerSec));
}

bool MusicStreamReader::due(std::uint64_t nowNs) {
  const std::uint64_t blockNs = static_cast<std::uint64_t>(cfg_.blockFrames * kNsPerSec / cfg_.rate);
  if (!started_) {
    started_ = true;
    outTs0_ = nowNs > blockNs ? nowNs - blockNs : 0;
    outFrames_ = 0;
  }
  const std::uint64_t outTs = outTs0_ + static_cast<std::uint64_t>(outFrames_ * kNsPerSec / cfg_.rate);
  return nowNs >= outTs + blockNs;
}

bool MusicStreamReader::healthy(const BridgeSnapshot& s, std::uint64_t nowNs, std::uint32_t& reason) const noexcept {
  reason = kRrNone;
  if (!s.attached || s.epoch == 0) {
    reason = (s.status & kStStopping) ? kRrStopping : kRrEngineGone;
    return false;
  }
  if (s.status & kStStopping) {
    reason = kRrStopping;
    return false;
  }
  if (s.heartbeatNs + static_cast<std::uint64_t>(cfg_.heartbeatTimeoutMs * 1e6) < nowNs) {
    reason = kRrEngineGone;
    return false;
  }
  if (s.sampleRate != cfg_.rate) {
    reason = kRrRateMismatch;
    return false;
  }
  if (!(s.status & kStRunning) || !(s.status & kStDeliverable) || s.anchorNs == 0) {
    reason = kRrNotDeliverable;
    return false;
  }
  return true;
}

std::int64_t MusicStreamReader::idealPos(const BridgeSnapshot& s, std::int64_t tC) const noexcept {
  return static_cast<std::int64_t>(s.anchorFrame) + nsToFrames(tC - static_cast<std::int64_t>(s.anchorNs));
}

std::uint32_t MusicStreamReader::readSamples(ProcessedFeed& feed, const BridgeSnapshot& s, std::int64_t ideal,
                                             float* dst) {
  const std::uint32_t n = cfg_.blockFrames;
  if (!posValid_ || ideal < 0) {
    pos_ = static_cast<std::uint64_t>(std::max<std::int64_t>(0, ideal));
    posValid_ = true;
  }
  const std::int64_t err = static_cast<std::int64_t>(pos_) - ideal;
  const std::int64_t slip = std::max<std::int64_t>(1, msToFrames(cfg_.slipThresholdMs));
  std::uint32_t want = n;
  if (std::llabs(err) > msToFrames(cfg_.jumpThresholdMs)) {
    pos_ = static_cast<std::uint64_t>(std::max<std::int64_t>(0, ideal));
    ++st_.jumps;
  } else if (err > slip) {
    want = n - 1;
    ++st_.slips;
  } else if (err < -slip) {
    want = n + 1;
    ++st_.slips;
  }

  std::uint32_t ch = 0;
  const std::uint32_t got = feed.read(s.epoch, pos_, want, dst, ch);
  if (ch == 1) {
    for (std::uint32_t i = 0; i < got; ++i) dst[2 * i + 1] = dst[2 * i];
  }
  pos_ += got;
  if (got < want) {
    for (std::uint32_t i = got; i < n + 1; ++i) dst[2 * i] = dst[2 * i + 1] = 0.0f;
    return std::min(got, n);
  }
  if (want == n - 1) {
    dst[2 * (n - 1)] = dst[2 * (n - 2)];
    dst[2 * (n - 1) + 1] = dst[2 * (n - 2) + 1];
  } else if (want == n + 1) {
    const std::uint32_t mid = n / 2;
    for (std::uint32_t i = mid; i < n; ++i) {
      dst[2 * i] = dst[2 * (i + 1)];
      dst[2 * i + 1] = dst[2 * (i + 1) + 1];
    }
  }
  return n;
}

std::uint64_t MusicStreamReader::process(std::uint64_t nowNs, ProcessedFeed& feed, float* const* out) {
  const std::uint32_t n = cfg_.blockFrames;
  const std::uint64_t blockNs = static_cast<std::uint64_t>(n * kNsPerSec / cfg_.rate);
  if (!started_) due(nowNs);
  std::uint64_t outTs = outTs0_ + static_cast<std::uint64_t>(outFrames_ * kNsPerSec / cfg_.rate);
  if (outTs + blockNs + 200000000ull < nowNs) {
    outTs0_ = nowNs > blockNs ? nowNs - blockNs : 0;
    outFrames_ = 0;
    outTs = outTs0_;
    ++st_.jumps;
  }

  const BridgeSnapshot s = feed.snapshot();
  bool epochChanged = false;
  if (s.epoch != epoch_) {
    epochChanged = epoch_ != 0;
    epoch_ = s.epoch;
    posValid_ = false;
    lastW_ = s.writeFrames;
  }
  if (s.writeFrames != lastW_) {
    lastW_ = s.writeFrames;
    st_.lastWriterProgressNs = nowNs;
  }

  std::uint32_t why = kRrNone;
  const bool ok = healthy(s, nowNs, why);
  const std::int64_t reserveNs = static_cast<std::int64_t>(cfg_.reserveMs * 1e6);
  const std::int64_t tC = static_cast<std::int64_t>(outTs) - reserveNs;
  const std::int64_t ideal = ok ? idealPos(s, tC) : -1;

  if (state_ == MusicReadState::playing) {
    if (!ok || epochChanged) {
      state_ = MusicReadState::idle;
      posValid_ = false;
      st_.reason = epochChanged ? kRrWriterChanged : why;
    }
  }

  if (state_ == MusicReadState::idle) {
    if (ok && ideal >= 0) {
      const std::int64_t avail = static_cast<std::int64_t>(s.writeFrames) - ideal;
      if (avail >= static_cast<std::int64_t>(n)) {
        pos_ = static_cast<std::uint64_t>(ideal);
        posValid_ = true;
        state_ = MusicReadState::playing;
        st_.reason = kRrNone;
      }
    } else if (!ok) {
      st_.reason = why;
    }
  }

  std::uint32_t got = 0;
  bool underran = false;
  if (state_ == MusicReadState::playing) {
    got = readSamples(feed, s, ideal, buf_.data());
    if (got < n) {
      ++st_.underruns;
      st_.reason = kRrUnderrun;
      state_ = MusicReadState::idle;
      posValid_ = false;
      underran = true;
    }
  }

  const float fadeInStep = 1.0f / std::max<float>(1.0f, static_cast<float>(msToFrames(cfg_.fadeInMs)));
  const float fadeOutStep = 1.0f / std::max<float>(1.0f, static_cast<float>(msToFrames(cfg_.fadeOutMs)));
  float* outL = out[0];
  float* outR = cfg_.outChannels > 1 ? out[1] : nullptr;

  for (std::uint32_t i = 0; i < n; ++i) {
    float l = 0.0f;
    float r = 0.0f;
    if (state_ == MusicReadState::playing && i < got) {
      gain_ = std::min(1.0f, gain_ + fadeInStep);
      l = buf_[2 * i] * gain_;
      r = buf_[2 * i + 1] * gain_;
      lastL_ = l;
      lastR_ = r;
    } else if (underran && i < got) {
      gain_ = std::max(0.0f, gain_ - fadeOutStep);
      l = buf_[2 * i] * gain_;
      r = buf_[2 * i + 1] * gain_;
      lastL_ = l;
      lastR_ = r;
    } else if (gain_ > 0.0f) {
      const float prevGain = gain_;
      gain_ = std::max(0.0f, gain_ - fadeOutStep);
      const float scale = prevGain > 1e-6f ? (gain_ / prevGain) : 0.0f;
      lastL_ *= scale;
      lastR_ *= scale;
      l = lastL_;
      r = lastR_;
    } else {
      lastL_ = 0.0f;
      lastR_ = 0.0f;
    }
    if (outR) {
      outL[i] = l;
      outR[i] = r;
    } else {
      outL[i] = 0.5f * (l + r);
    }
  }

  st_.state = state_;
  st_.readerState = state_ == MusicReadState::playing ? kRsProcessed : kRsIdle;
  st_.alignMs = cfg_.reserveMs;
  st_.aheadMs = (ok && ideal >= 0)
                    ? 1000.0 * (static_cast<double>(s.writeFrames) - static_cast<double>(ideal)) / cfg_.rate
                    : 0.0;
  ++st_.blocksOutput;
  if (state_ == MusicReadState::playing) ++st_.playingBlocks;
  outFrames_ += n;
  return outTs;
}

}}  // namespace es::bridge
