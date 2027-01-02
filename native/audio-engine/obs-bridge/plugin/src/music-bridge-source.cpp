/*
Elitesand Music Bridge (OBS audio source plugin)
Copyright (C) 2026 Elitesand Pro contributors

This program is free software; you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation; either version 2 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License along
with this program. If not, see <https://www.gnu.org/licenses/>
*/

// 「聲嶼伴奏」音訊來源：直接從共享記憶體（預設頻道 "music"）接收聲嶼雙路音訊路由的
// 直播伴奏立體聲串流，不經虛擬音訊線、不經瀏覽器 AudioShifter、不設備援與鎖定。

#include <obs-module.h>
#include <media-io/audio-io.h>
#include <util/platform.h>
#include <plugin-support.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "core/music_stream_reader.h"
#include "transport/bridge_transport.h"

using namespace es::bridge;

namespace {

constexpr const char *kSourceId = "elitesand_music_bridge_source";

class ReaderFeed final : public ProcessedFeed {
public:
	explicit ReaderFeed(BridgeReader &r) : r_(r) {}
	BridgeSnapshot snapshot() override { return r_.snapshot(); }
	std::uint32_t read(std::uint64_t e, std::uint64_t p, std::uint32_t f, float *d, std::uint32_t &c) override
	{
		return r_.read(e, p, f, d, c);
	}

private:
	BridgeReader &r_;
};

struct MusicBridge {
	obs_source_t *self = nullptr;

	std::mutex cfgM;
	std::string channel = "music";

	std::thread worker;
	std::atomic<bool> run{false};
	BridgeReader reader;
	ReaderFeed feed{reader};
	MusicStreamReader stream;

	std::mutex stM;
	MusicReaderStats lastStats;
	bool engineAttached = false;
	bool engineLive = false;
	std::uint32_t engineRate = 0;
	std::uint32_t obsRate = 0;
};

void workerMain(MusicBridge *b)
{
	std::uint64_t nextOpen = 0;
	std::string openedChannel;
	MusicReadState lastState = MusicReadState::idle;
	std::vector<float> l, r;

	while (b->run.load(std::memory_order_acquire)) {
		const std::uint64_t now = os_gettime_ns();
		std::string ch;
		{
			std::lock_guard<std::mutex> lk(b->cfgM);
			ch = b->channel;
		}

		audio_t *audio = obs_get_audio();
		const std::uint32_t rate = audio ? audio_output_get_sample_rate(audio) : 48000;
		const std::uint32_t chans = audio ? (audio_output_get_channels(audio) > 1 ? 2 : 1) : 2;
		if (rate != b->stream.config().rate || chans != b->stream.config().outChannels) {
			MusicReaderConfig cfg = b->stream.config();
			cfg.rate = rate;
			cfg.outChannels = chans;
			cfg.blockFrames = rate >= 3200 ? rate / 200 : 16;
			b->stream.setConfig(cfg);
		}

		if (ch != openedChannel) {
			b->reader.close();
			openedChannel = ch;
			nextOpen = 0;
		}
		if (!b->reader.isOpen() && now >= nextOpen) {
			std::string err;
			b->reader.open(ch, err);
			nextOpen = now + 500000000ull;
		}
		if (b->reader.isOpen())
			b->reader.claimSlot(now);

		const std::uint32_t n = b->stream.config().blockFrames;
		l.resize(n);
		r.resize(n);
		float *planes[2] = {l.data(), r.data()};
		while (b->stream.due(now)) {
			const std::uint64_t ts = b->stream.process(now, b->feed, planes);
			struct obs_source_audio a = {};
			a.data[0] = reinterpret_cast<const uint8_t *>(l.data());
			if (chans > 1)
				a.data[1] = reinterpret_cast<const uint8_t *>(r.data());
			a.frames = n;
			a.speakers = chans > 1 ? SPEAKERS_STEREO : SPEAKERS_MONO;
			a.format = AUDIO_FORMAT_FLOAT_PLANAR;
			a.samples_per_sec = rate;
			a.timestamp = ts;
			obs_source_output_audio(b->self, &a);
		}

		const MusicReaderStats &st = b->stream.stats();
		if (st.state != lastState) {
			obs_log(LOG_INFO, "channel=%s state=%s reason=%u rate=%u ahead_ms=%.1f underruns=%llu",
				openedChannel.c_str(), MusicStreamReader::stateName(st.state), st.reason, rate,
				st.aheadMs, (unsigned long long)st.underruns);
			lastState = st.state;
		}

		if (ReaderSlot *slot = b->reader.slot()) {
			slot->wantRate.store(rate, std::memory_order_relaxed);
			slot->path.store(st.state == MusicReadState::playing ? kPathProcessed : kPathRaw,
					 std::memory_order_relaxed);
			slot->state.store(st.readerState, std::memory_order_relaxed);
			slot->reason.store(st.reason, std::memory_order_relaxed);
			slot->failuresRecent.store(0, std::memory_order_relaxed);
			slot->stableNeededMs.store(0, std::memory_order_relaxed);
			slot->failoversTotal.store(0, std::memory_order_relaxed);
			slot->returnsTotal.store(0, std::memory_order_relaxed);
			slot->underruns.store(st.underruns, std::memory_order_relaxed);
			slot->lastFailoverNs.store(0, std::memory_order_relaxed);
			slot->alignNs.store(static_cast<std::int64_t>(st.alignMs * 1e6), std::memory_order_relaxed);
			slot->muteIntent.store(0, std::memory_order_relaxed);
			b->reader.publishHeartbeat(now);
		}

		{
			std::lock_guard<std::mutex> lk(b->stM);
			b->lastStats = st;
			const BridgeSnapshot s = b->reader.snapshot();
			b->engineAttached = b->reader.isOpen();
			b->engineLive = s.epoch != 0 && s.heartbeatNs + 500000000ull > now;
			b->engineRate = s.sampleRate;
			b->obsRate = rate;
		}
		std::this_thread::sleep_for(std::chrono::milliseconds(2));
	}
}

const char *mbGetName(void *)
{
	return obs_module_text("SourceName");
}

void mbUpdate(void *data, obs_data_t *settings)
{
	auto *b = static_cast<MusicBridge *>(data);
	std::string ch = obs_data_get_string(settings, "channel");
	if (!validChannelName(ch.c_str()))
		ch = "music";
	std::lock_guard<std::mutex> lk(b->cfgM);
	b->channel = ch;
}

void *mbCreate(obs_data_t *settings, obs_source_t *source)
{
	auto *b = new MusicBridge();
	b->self = source;
	mbUpdate(b, settings);
	b->run.store(true, std::memory_order_release);
	b->worker = std::thread(workerMain, b);
	return b;
}

void mbDestroy(void *data)
{
	auto *b = static_cast<MusicBridge *>(data);
	b->run.store(false, std::memory_order_release);
	if (b->worker.joinable())
		b->worker.join();
	b->reader.close();
	delete b;
}

void mbDefaults(obs_data_t *settings)
{
	obs_data_set_default_string(settings, "channel", "music");
}

std::string statusText(MusicBridge &b)
{
	MusicReaderStats st;
	bool attached = false, live = false;
	std::uint32_t er = 0, orate = 0;
	{
		std::lock_guard<std::mutex> lk(b.stM);
		st = b.lastStats;
		attached = b.engineAttached;
		live = b.engineLive;
		er = b.engineRate;
		orate = b.obsRate;
	}
	std::string s;
	s += obs_module_text("Status.Engine");
	s += live ? obs_module_text("Status.EngineLive")
		  : attached ? obs_module_text("Status.EngineStopped") : obs_module_text("Status.EngineNotFound");
	if (live && er && er != orate) {
		s += "\n";
		s += obs_module_text("Status.RateAdapting");
	}
	s += "\n";
	s += obs_module_text("Status.Stream");
	s += st.state == MusicReadState::playing ? obs_module_text("Status.StreamPlaying")
						 : obs_module_text("Status.StreamIdle");
	char buf[200];
	std::snprintf(buf, sizeof buf, obs_module_text("Status.Counters"), (unsigned)orate, st.aheadMs,
		      (unsigned long long)st.underruns);
	s += "\n";
	s += buf;
	return s;
}

bool onRefresh(obs_properties_t *props, obs_property_t *, void *data)
{
	auto *b = static_cast<MusicBridge *>(data);
	const std::string text = statusText(*b);
	obs_property_t *p = obs_properties_get(props, "status");
	if (p)
		obs_property_set_long_description(p, text.c_str());
	obs_data_t *s = obs_source_get_settings(b->self);
	obs_data_set_string(s, "status", text.c_str());
	obs_data_release(s);
	return true;
}

obs_properties_t *mbProperties(void *data)
{
	auto *b = static_cast<MusicBridge *>(data);
	obs_properties_t *props = obs_properties_create();
	obs_properties_add_text(props, "channel", obs_module_text("Channel"), OBS_TEXT_DEFAULT);
	obs_properties_add_text(props, "status", obs_module_text("Status"), OBS_TEXT_INFO);
	if (b) {
		obs_data_t *s = obs_source_get_settings(b->self);
		obs_data_set_string(s, "status", statusText(*b).c_str());
		obs_data_release(s);
	}
	obs_properties_add_button(props, "refresh", obs_module_text("Refresh"), onRefresh);
	obs_properties_add_text(props, "notice", obs_module_text("Notice"), OBS_TEXT_INFO);
	return props;
}

} // namespace

extern "C" void es_register_music_bridge_source(void)
{
	struct obs_source_info info = {};
	info.id = kSourceId;
	info.type = OBS_SOURCE_TYPE_INPUT;
	info.output_flags = OBS_SOURCE_AUDIO;
	info.get_name = mbGetName;
	info.create = mbCreate;
	info.destroy = mbDestroy;
	info.update = mbUpdate;
	info.get_defaults = mbDefaults;
	info.get_properties = mbProperties;
	info.icon_type = OBS_ICON_TYPE_AUDIO_OUTPUT;
	obs_register_source(&info);
}

extern "C" void es_music_bridge_unload(void)
{
}
