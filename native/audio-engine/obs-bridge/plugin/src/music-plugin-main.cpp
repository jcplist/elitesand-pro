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

#include <obs-module.h>
#include <plugin-support.h>

OBS_DECLARE_MODULE()
OBS_MODULE_USE_DEFAULT_LOCALE(PLUGIN_NAME, "en-US")

extern "C" void es_register_music_bridge_source(void);
extern "C" void es_music_bridge_unload(void);

MODULE_EXPORT const char *obs_module_description(void)
{
	return "Receives stereo backing music directly from Elitesand Pro through shared memory without virtual audio cables.";
}

bool obs_module_load(void)
{
	es_register_music_bridge_source();
	obs_log(LOG_INFO, "plugin loaded (version %s)", PLUGIN_VERSION);
	return true;
}

void obs_module_unload(void)
{
	es_music_bridge_unload();
	obs_log(LOG_INFO, "plugin unloaded");
}
